/**
 * Runs the real Mini App for three people, against real conductors and a stand-in Telegram.
 * Needs the dev shell, a built hApp and gateway, and Google Chrome.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeHashFromBase64, encodeHashToBase64, type ActionHash } from "@holochain/client";
import type { Page } from "playwright-core";
import { ZomeClient } from "../../bridge/holochain.ts";
import {
  api,
  dir,
  join_,
  main,
  openAs,
  outgoing,
  port,
  press,
  sees,
  sent,
  signedInitData,
  snap,
  startServer,
  step,
  stopServer,
  until,
  url,
} from "./kit.ts";

const OWNER = { id: 111, first_name: "Olive" };
const BOB = { id: 222, first_name: "Bob", username: "bob" };
const start = () =>
  startServer("miniapp/server/main.ts", {
    MINIAPP_URL: "https://example.test",
    MINIAPP_PORT: String(port),
    MINIAPP_STATE: join(dir, "state"),
  });

async function write(page: Page, text: string): Promise<void> {
  await page.getByLabel("Write a private note").fill(text);
  await press(page, "Send");
  await page.locator(".thread li.mine", { hasText: text }).waitFor({ timeout: 60_000 });
}

await main(async () => {
  await start();
  // The second conductor, because the server is signing in to the first
  const native = new ZomeClient(port + 4, "private-notes", "private_notes", "private_notes", [
    "list_inbox",
    "get_message",
    "list_profiles",
    "get_profile",
    "send_message",
    "set_profile",
  ]);
  type Ref = { action_hash: ActionHash };
  const agentNamed = (name: string) =>
    until(`${name}'s profile`, async () => {
      for (const ref of await native.call<Ref[]>("list_profiles", null)) {
        const profile = await native.call<{ agent: Uint8Array; name: string } | null>("get_profile", ref.action_hash);
        if (profile?.name === name) return encodeHashToBase64(profile.agent);
      }
      return undefined;
    });

  const olive = await openAs("olive", OWNER);
  await step("the owner joins without needing approval", async () => {
    await sees(olive, "Your name");
    await snap(olive, "1-welcome");
    await join_(olive, "Olive");
    await sees(olive, "Nobody else is here yet");
  });
  const oliveKey = await agentNamed("Olive");

  let bob = await openAs("bob", BOB);
  await step("someone new has to wait, and the owner is told", async () => {
    await join_(bob, "Bob");
    await sees(bob, "The owner needs to approve you");
    await until("the message to the owner", () => sent.some((m) => m.chat_id === OWNER.id && /Bob.*@bob/.test(m.text)));
  });

  await step("nobody can approve themselves or use the gateway uninvited", async () => {
    const waiting = JSON.parse(readFileSync(join(dir, "state/members.json"), "utf8")).waiting[0].agent as string;
    for (const initData of ["", signedInitData(BOB), signedInitData(OWNER, "2:wrong-token")]) {
      assert.equal((await api("decide", { agent: waiting, action: "approve", initData })).status, 403);
    }
    const dna = "uhC0k".padEnd(53, "A");
    assert.equal((await fetch(`${url}dht/${dna}/record/${oliveKey}`)).status, 401);
    assert.equal((await fetch(`${url}admin/agents`)).status, 404);
  });

  await step("the owner approves them", async () => {
    await press(olive, "Review");
    await sees(olive, /Bob \(@bob\)/);
    await snap(olive, "2-approve");
    await press(olive, "Approve");
    await sees(bob, "Olive");
    await press(olive, "Back");
    await sees(olive, "Bob");
  });
  const bobKey = await agentNamed("Bob");

  await step("they exchange private notes", async () => {
    await press(olive, /^Bob/);
    await write(olive, "SECRET-one: meet at 7 🎉");
    await press(bob, /Olive/);
    await sees(bob, "SECRET-one: meet at 7 🎉");
    await write(bob, "SECRET-two: <b>see you</b> there");
    await sees(olive, "SECRET-two: <b>see you</b> there");
    await snap(olive, "3-conversation");
  });

  await step("both see the same safety code", async () => {
    await press(olive, "Safety code");
    await press(bob, "Safety code");
    const codes = await Promise.all([olive, bob].map((p) => p.locator(".code").innerText()));
    assert.match(codes[0]!.replace(/\s/g, ""), /^\d{60}$/);
    assert.equal(codes[0], codes[1]);
    await snap(olive, "4-safety-code");
    await press(olive, "They match");
    await sees(olive, "Checked ✓");
    await press(bob, "Back");
  });

  await step("no note text left either device, or reached the conductors", async () => {
    assert(outgoing.length > 20);
    assert(!outgoing.some((data) => data.includes("SECRET")));
    const inbox = await native.call<Ref[]>("list_inbox", decodeHashFromBase64(bobKey));
    const stored = await native.call<{ sealed: Uint8Array }>("get_message", inbox[0]!.action_hash);
    assert(!Buffer.from(stored.sealed).includes("SECRET"));
    assert.equal((stored.sealed.length - 1 - 24 - 16) % 256, 0); // Padded, so the length says little
  });

  await step("someone away gets an alert that says nothing about the note", async () => {
    await bob.context().close();
    await sleep(21_000);
    await write(olive, "SECRET-three");
    const alert = await until("the alert", () => sent.find((m) => m.chat_id === BOB.id));
    assert.equal(alert.text, "You have a new private note.");
    assert(!sent.some((m) => m.text.includes("SECRET") || (m.chat_id === BOB.id && m.text.includes("Olive"))));
  });

  let phrase = "";
  await step("notes are still there after closing and reopening", async () => {
    bob = await openAs("bob", BOB);
    await sees(bob, "SECRET-three");
    await snap(bob, "5-contacts");
    await press(bob, /Olive/);
    await sees(bob, "SECRET-two");
    await press(bob, "Back");
    await press(bob, "Show recovery phrase");
    await press(bob, "Show the words");
    phrase = (await bob.locator(".phrase li").allInnerTexts()).join(" ");
    assert.equal(phrase.split(" ").length, 24);
    await press(bob, "I've written them down");
  });

  await step("a stranger's forged note is not shown as genuine", async () => {
    await native.call("set_profile", "Mallory");
    await native.call("send_message", { to: decodeHashFromBase64(oliveKey), sealed: new Uint8Array(300).fill(1) });
    await press(olive, "Back");
    await sees(olive, "This note couldn't be opened");
  });

  await step("conductors reject names and notes that break the rules", async () => {
    await assert.rejects(native.call("set_profile", "x".repeat(41)), /1 to 40 characters/);
    await assert.rejects(
      native.call("send_message", { to: decodeHashFromBase64(oliveKey), sealed: new Uint8Array(10_001) }),
      /10,000 bytes/,
    );
  });

  await step("everything survives a server restart", async () => {
    await stopServer();
    await start();
    await press(olive, /^Bob/);
    await write(olive, "SECRET-four");
    await press(bob, /Olive/);
    await sees(bob, "SECRET-four");
  });

  await step("a recovery phrase restores identity and notes on a new device", async () => {
    await bob.context().close();
    bob = await openAs("bob-new-phone", BOB);
    await press(bob, "I have a recovery phrase");
    await bob.getByLabel("Your 24 words").fill(phrase.replace(/^\w+/, "zebra"));
    await press(bob, "Restore");
    await sees(bob, "aren't a valid recovery phrase");
    await bob.getByLabel("Your 24 words").fill(phrase);
    await press(bob, "Restore");
    await press(bob, /Olive/);
    for (const text of ["SECRET-one", "SECRET-two", "SECRET-four"]) await sees(bob, text);
    await write(bob, "SECRET-five from the new phone");
    await sees(olive, "SECRET-five from the new phone");
    await snap(bob, "6-restored");
  });

  await step("someone who is removed loses access", async () => {
    await press(olive, "Back");
    await press(olive, "Settings");
    await press(olive, "People");
    await press(olive, "Remove");
    await press(olive, "Remove");
    await sees(bob, "You're not a member of this group");
    assert(
      !JSON.parse(readFileSync(join(dir, "state/members.json"), "utf8")).approved.some(
        (p: { agent: string }) => p.agent === bobKey,
      ),
    );
    await press(olive, "Back");
    await press(olive, /^Bob/);
    assert(await olive.getByLabel("Write a private note").isDisabled());
  });

  await step("someone in an ordinary browser is marked as unconfirmed", async () => {
    const carol = await openAs("carol");
    await join_(carol, "Carol");
    await sees(carol, "The owner needs to approve you");
    await press(olive, "Back");
    await press(olive, "Review");
    await sees(olive, "Not confirmed by Telegram");
    await press(olive, "Approve");
    await sees(carol, "Olive");
  });

  assert(!outgoing.some((data) => data.includes("SECRET") || data.includes(phrase)));
});
