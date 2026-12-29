/** Runs the call test page on two devices with pretend cameras. Needs Google Chrome. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { dir, main, openAs, port, press, sees, sent, snap, startServer, step, url } from "../../miniapp/test/kit.ts";

// As strict about starting sound as Telegram on Android is
const ARGS = ["--no-sandbox", "--use-fake-device-for-media-stream", "--autoplay-policy=user-gesture-required"];
const ALLOW = { args: [...ARGS, "--use-fake-ui-for-media-stream"] };
const results = join(dir, "results.txt");

await main(async () => {
  await startServer("calltest/main.ts", {
    CALLTEST_URL: "https://example.test:10003",
    CALLTEST_PORT: String(port),
    CALLTEST_RESULTS: results,
  });
  let key = "";
  const line = (page: Awaited<ReturnType<typeof openAs>>, name: string, state: string) =>
    page.locator(`li[data-state="${state}"]`, { hasText: name });

  await step("the bot sends a button with the page's address", async () => {
    for (let i = 0; i < 50 && !sent.length; i++) await new Promise((r) => setTimeout(r, 100));
    const { reply_markup } = sent[0] as unknown as {
      reply_markup: { inline_keyboard: { web_app: { url: string } }[][] };
    };
    const address = new URL(reply_markup.inline_keyboard[0]![0]!.web_app.url);
    assert.equal(address.host, "example.test:10003");
    key = address.searchParams.get("key")!;
    assert.match(key, /^[0-9a-f]{24}$/);
  });

  await step("without the key, there's no call and no report", async () => {
    assert.equal((await fetch(`${url}report?key=wrong`, { method: "POST", body: "x" })).status, 403);
    const refused = await new Promise((done) => {
      const socket = new WebSocket(`ws://localhost:${port}/signal`);
      socket.on("open", () => done(false)).on("error", () => done(true));
    });
    assert(refused);
    assert(!existsSync(results));
  });

  const phone = await openAs("phone", { id: 111 }, { ...ALLOW, isMobile: true, hasTouch: true });
  const laptop = await openAs("laptop", undefined, ALLOW);
  await step("every check passes on a capable browser", async () => {
    for (const page of [phone, laptop]) {
      await page.goto(`${url}?key=${key}`);
      await press(page, "Start the checks");
    }
    await sees(phone, "Checks finished");
    await sees(laptop, "Checks finished");
    await snap(phone, "1-checks");
    console.log(
      (await phone.locator("#device li").allInnerTexts()).map((t) => `    ${t.replace("\n", ": ")}`).join("\n"),
    );
    for (const name of [
      "Camera and microphone allowed",
      "Camera picture",
      "Microphone sound",
      "WebRTC on this device",
      "MoQ: video formats",
      "MoQ: sound format",
      "MoQ: WebSocket route",
    ]) {
      await line(phone, name, "good").waitFor({ timeout: 5000 });
    }
  });

  await step("two devices call each other", async () => {
    await press(phone, "Join the test call");
    await sees(phone, "Waiting for the other device");
    await press(laptop, "Join the test call");
    for (const page of [phone, laptop]) {
      await line(page, "Call", "good").getByText("Receiving sound and video").waitFor({ timeout: 20_000 });
      await line(page, "How it connected", "good").waitFor();
      await line(page, "Playing the other side", "good").waitFor();
      // The picture is moving, not only arriving
      const played = () => page.locator("#theirs").evaluate((v: HTMLVideoElement) => v.currentTime);
      const before = await played();
      await new Promise((r) => setTimeout(r, 1000));
      assert((await played()) > before + 0.4);
    }
    await phone.locator("#videos").scrollIntoViewIfNeeded();
    await snap(phone, "2-call");
  });

  await step("switching cameras doesn't break the call", async () => {
    await press(phone, "Switch camera");
    await line(phone, "Switching cameras", "good").waitFor();
    await new Promise((r) => setTimeout(r, 4500));
    await line(laptop, "Call", "good").getByText("Receiving sound and video").waitFor();
  });

  await step("a third device is turned away, and people can leave and rejoin", async () => {
    const third = await openAs("third", undefined, ALLOW);
    await third.goto(`${url}?key=${key}`);
    await press(third, "Start the checks");
    await press(third, "Join the test call");
    await sees(third, "Two devices are already in the call");
    await third.context().close();
    await press(laptop, "Leave the call");
    await sees(phone, "The other device left");
    await press(phone, "Join the test call");
    await press(laptop, "Join the test call");
    await sees(phone, "Connected.");
  });

  const hide = (hidden: boolean) =>
    phone.evaluate(
      `Object.defineProperty(document, "hidden", { configurable: true, value: ${hidden} });
       document.dispatchEvent(new Event("visibilitychange"));`,
    );

  await step("coming back from another app is reported", async () => {
    await hide(true);
    await new Promise((r) => setTimeout(r, 6000));
    await hide(false);
    await line(phone, "Away and back", "good").getByText("sound kept arriving").waitFor({ timeout: 10_000 });
  });

  await step("a call that breaks makes itself a new route", async () => {
    const route = () => phone.evaluate("call.pc.localDescription.sdp.match(/ice-ufrag:(.+)/)[1]");
    const before = await route();
    for (const page of [phone, laptop]) await page.evaluate("void reconnect(call)");
    await sees(phone, "Trying to reconnect");
    await new Promise((r) => setTimeout(r, 3000));
    assert.notEqual(await route(), before);
    // It was never really down, so the page isn't told that it's back
    for (const page of [phone, laptop]) await page.evaluate("call.pc.onconnectionstatechange()");
    await line(phone, "Reconnecting", "good").waitFor();
    await new Promise((r) => setTimeout(r, 4500));
    await line(phone, "Call", "good").getByText("Receiving sound and video").waitFor();
  });

  await step("a camera that stopped while away is reopened", async () => {
    await phone.evaluate("stream.getVideoTracks()[0].stop()");
    await hide(true);
    await new Promise((r) => setTimeout(r, 4000));
    await hide(false);
    await line(phone, "Away and back", "mixed").getByText("works again after reopening").waitFor({ timeout: 20_000 });
    await new Promise((r) => setTimeout(r, 4500));
    await line(laptop, "Call", "good").getByText("Receiving sound and video").waitFor();
  });

  await step("the results reach the computer, without addresses", async () => {
    await sees(phone, "Sent to your computer");
    await new Promise((r) => setTimeout(r, 2000));
    const text = readFileSync(results, "utf8");
    for (const part of ["Camera picture", "How it connected", "Away and back"]) assert(text.includes(part), part);
    assert(!/\b(10|100|127|172|192)\.\d+\.\d+\.\d+/.test(text), "an address was included");
  });

  await step("someone who refuses the camera is told so, and the other checks still run", async () => {
    const shy = await openAs("shy", undefined, { args: [...ARGS, "--deny-permission-prompts"] });
    await shy.goto(`${url}?key=${key}`);
    await press(shy, "Start the checks");
    await sees(shy, "Checks finished");
    await line(shy, "Camera and microphone allowed", "bad").getByText("Not allowed").waitFor();
    await line(shy, "MoQ: video formats", "good").waitFor();
    await shy.context().close();
  });

  await step("a computer with no camera or microphone can still join", async () => {
    await press(laptop, "Leave the call");
    await laptop.context().close();
    const bare = await openAs("bare", undefined, { args: ["--no-sandbox", "--use-fake-ui-for-media-stream"] });
    await bare.goto(`${url}?key=${key}`);
    await press(bare, "Start the checks");
    await sees(bare, "Checks finished");
    await line(bare, "Camera and microphone allowed", "bad").getByText("None was found").waitFor();
    await line(bare, "WebRTC on this device", "good").waitFor();
    assert.equal(await bare.getByText("Microphone sound").count(), 0);
    await press(phone, "Join the test call");
    await press(bare, "Join the test call");
    for (const page of [phone, bare]) {
      await sees(page, "Connected.");
      await line(page, "Call", "good").getByText("Receiving sound and video").waitFor({ timeout: 20_000 });
    }
    await snap(bare, "3-bare");
  });
});
