/**
 * Plays whole games of Imposter with four people, one of them on a touch screen.
 * Needs the dev shell, a built hApp and gateway, and Google Chrome.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { decode } from "@msgpack/msgpack";
import type { Page } from "playwright-core";
import {
  dir,
  join_,
  main,
  openAs,
  outgoing,
  port,
  press,
  recoveryPhrase,
  sees,
  snap,
  startServer,
  step,
  until,
} from "../../miniapp/test/kit.ts";
import { TASKS, WALK_SPEED, moveWithin } from "../page/game/world.ts";

type Spot = { x: number; y: number };
type Player = { name: string; page: Page };

const PHONE = { hasTouch: true, isMobile: true };
const NAMES = ["Olive", "Bob", "Cat", "Dan"];
const ROOM = "SHIP-1";
const CHAT = "It was definitely Bob in the vents";

const hud = (page: Page) => page.locator("#hud");
const button = (page: Page, act: string) => page.locator(`[data-act="${act}"]`).first();
const isImpostor = async (page: Page) =>
  (await hud(page).locator(".tag.impostor", { hasText: "IMPOSTOR" }).count()) > 0;
const rejoin = (page: Page) => button(page, "join").click({ timeout: 90_000 });
const where = async (page: Page): Promise<Spot> => {
  const [x, y] = (await page.locator("#map").getAttribute("data-me"))!.split(",").map(Number);
  return { x: x!, y: y! };
};
const distance = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);

/** Finds a way round the walls, on a coarse grid. */
function route(from: Spot, to: Spot, near: number): Spot[] {
  const STEP = 20;
  const MARGIN = 10; // Keeps clear of the walls, so small overshoots don't catch on them
  const roomy = (p: Spot) =>
    [-MARGIN, MARGIN].every(
      (d) => moveWithin(p.x, p.y, d, 0, false).x === p.x + d && moveWithin(p.x, p.y, 0, d, false).y === p.y + d,
    );
  const id = (p: Spot) => `${p.x},${p.y}`;
  const start = { x: Math.round(from.x), y: Math.round(from.y) };
  const cameFrom = new Map<string, Spot | null>([[id(start), null]]);
  const queue = [start];
  for (let at = queue.shift(); at; at = queue.shift()) {
    if (distance(at, to) < near) {
      const path: Spot[] = [];
      for (let p: Spot | null | undefined = at; p; p = cameFrom.get(id(p))) path.unshift(p);
      return path;
    }
    for (const [dx, dy] of [
      [STEP, 0],
      [-STEP, 0],
      [0, STEP],
      [0, -STEP],
    ] as const) {
      let p: Spot = at;
      for (let i = 0; i < STEP / 4; i++) p = moveWithin(p.x, p.y, Math.sign(dx) * 4, Math.sign(dy) * 4, false);
      if (p.x !== at.x + dx || p.y !== at.y + dy || cameFrom.has(id(p)) || !roomy(p)) continue;
      cameFrom.set(id(p), at);
      queue.push(p);
    }
  }
  throw new Error("No way there");
}

async function walk(page: Page, to: Spot, near = 30): Promise<void> {
  const path = route(await where(page), to, near);
  const held = new Set<string>();
  const hold = async (want: string[]) => {
    for (const key of [...held]) if (!want.includes(key)) await page.keyboard.up(key).then(() => held.delete(key));
    for (const key of want) if (!held.has(key)) await page.keyboard.down(key).then(() => held.add(key));
  };
  for (const [i, spot] of path.entries()) {
    const close = i === path.length - 1 ? 8 : 10;
    for (const end = Date.now() + 15_000; ; await sleep(15)) {
      const at = await where(page);
      if (distance(at, spot) < close) break;
      if (Date.now() > end) throw new Error(`Stuck at ${at.x},${at.y}, heading for ${spot.x},${spot.y}`);
      const slack = WALK_SPEED * 1.05;
      await hold([
        ...(spot.x - at.x > slack ? ["d"] : at.x - spot.x > slack ? ["a"] : []),
        ...(spot.y - at.y > slack ? ["s"] : at.y - spot.y > slack ? ["w"] : []),
      ]);
    }
  }
  await hold([]);
}

async function winMiniGame(page: Page, task: number): Promise<void> {
  const card = page.locator("#minigame");
  const click = (what: string) => card.locator(`[data-mg="${what}"]`).first().click();
  if (task === 0) {
    const target = await card.locator(".mg-target").evaluate((e) => parseFloat((e as HTMLElement).style.left));
    await card.locator("#mg-slider").fill(String(Math.round(target)));
    await click("lock");
  } else if (task === 1) {
    for (let i = 0; i < 6; i++) await click("pump");
  } else if (task === 2) {
    // Too quick for a test to time by hand, so it presses the button from inside the page
    await page.evaluate(async () => {
      for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 15))) {
        const dial = document.querySelector<HTMLElement>("#minigame .mg-dial");
        if (!dial) return;
        const zone = Number(/from (\d+)deg/.exec(dial.style.background)?.[1] ?? 0);
        const angle = Number(
          /([\d.]+)deg/.exec(document.querySelector<HTMLElement>("#mg-needle")!.style.transform)?.[1] ?? 0,
        );
        const into = (angle - zone + 360) % 360;
        if (into > 10 && into < 35) document.querySelector<HTMLElement>('[data-mg="stop"]')!.click();
      }
    });
  } else if (task === 3) {
    while (await card.locator(".mg-cell.red").count()) await card.locator(".mg-cell.red").first().click();
  } else if (task === 4) {
    for (let n = 1; n <= 5; n++) await card.locator(`[data-n="${n}"]`).click();
  } else if (task === 5) await click("scan");
  else await click("confirm");
  await card.waitFor({ state: "hidden" });
}

/** What was sent for storage, opened up as far as anyone else could. */
function published(): Record<string, unknown>[] {
  return outgoing.flatMap((body) => {
    if (!body.includes('"op_data"')) return [];
    const { ops } = JSON.parse(body) as { ops: { op_data: string }[] };
    return ops.map((op) => decode(Buffer.from(op.op_data, "base64")) as Record<string, unknown>);
  });
}

await main(async () => {
  await startServer("imposter/server/main.ts", {
    IMPOSTER_URL: "https://example.test",
    IMPOSTER_BOT_TOKEN: "1:test",
    IMPOSTER_PORT: String(port),
    IMPOSTER_STATE: join(dir, "state"),
  });
  const players: Player[] = [];
  for (const [i, name] of NAMES.entries()) {
    const page = await openAs(name, { id: 111 * (i + 1), first_name: name }, i === 0 ? PHONE : {});
    players.push({ name, page });
  }
  const [olive, bob] = players.map((p) => p.page) as [Page, Page];
  const everyone = (run: (p: Player) => Promise<unknown>) => Promise.all(players.map(run));
  let impostor!: Player;
  let crew: Player[] = [];

  await step("everyone joins the group", async () => {
    await join_(olive, "Olive");
    await sees(olive, "TRUST NO ONE");
    for (const { name, page } of players.slice(1)) await join_(page, name);
    await press(olive, "Settings and people");
    await press(olive, "People");
    for (const { name } of players.slice(1)) {
      await sees(olive, name);
      await press(olive, "Approve");
      await sleep(700);
    }
    await press(olive, "Back");
    await press(olive, "Back");
    await everyone(({ page }) => sees(page, "TRUST NO ONE"));
    await snap(olive, "1-menu");
  });

  await step("the host opens a room, and the others join with its code", async () => {
    await press(olive, "Host Game");
    await olive.locator("#f-code").fill(ROOM);
    await olive.locator("#f-code").blur();
    await olive.locator("#f-players").selectOption("4");
    await olive.locator("#f-tasks").selectOption("1");
    await snap(olive, "2-host");
    const began = Date.now();
    await button(olive, "create").click({ timeout: 60_000 });
    await olive.getByText("GAME LOBBY").waitFor({ timeout: 200_000 });
    console.log(`  the room took ${Math.round((Date.now() - began) / 1000)} s to open`);
    for (const { page } of players.slice(1)) {
      await page.locator("#f-code").fill(ROOM);
      await page.locator("#f-code").blur();
      await button(page, "join").click({ timeout: 60_000 });
      await page.getByText("GAME LOBBY").waitFor({ timeout: 60_000 });
    }
    await sees(olive, "4 / 4 players");
    await everyone(({ page }) =>
      page.locator(".connection-status", { hasText: "Connected" }).waitFor({ timeout: 60_000 }),
    );
    await snap(olive, "3-lobby");
  });

  await step("chat reaches everyone, and only them", async () => {
    await bob.locator("#chat-input").fill(CHAT);
    await bob.locator("#chat-input").press("Enter");
    await everyone(({ page }) => page.locator("#chat-log", { hasText: CHAT }).waitFor({ timeout: 10_000 }));
    assert(!outgoing.some((sentOut) => sentOut.includes(CHAT)), "the chat was sent unencrypted");
  });

  await step("everyone learns their own role and tasks", async () => {
    await olive.locator("#f-kill-cooldown").selectOption("10");
    await sleep(2500);
    await olive.locator("#f-discussion").selectOption("0");
    await sleep(2500);
    const began = Date.now();
    await button(olive, "start").click();
    await everyone(({ page }) => hud(page).getByText("Identity Verified").waitFor({ timeout: 60_000 }));
    await everyone(({ page }) =>
      hud(page)
        .getByText(/Your (cover )?tasks:/)
        .waitFor({ timeout: 60_000 }),
    );
    console.log(`  dealt in ${Math.round((Date.now() - began) / 1000)} s`);
    const roles = await Promise.all(players.map((p) => isImpostor(p.page)));
    assert.equal(roles.filter(Boolean).length, 1, "there should be one impostor");
    impostor = players[roles.indexOf(true)]!;
    crew = players.filter((p) => p !== impostor);
    console.log(`  the impostor is ${impostor.name}`);
    await snap(olive, "4-playing");
    await snap(bob, "4-playing-desktop");
  });

  await step("the sealed roles never leave the host's device", async () => {
    const text = (op: unknown) => JSON.stringify(op, (_, v: unknown) => (typeof v === "bigint" ? "" : v));
    const open = /"Present"|"entry_type":"App"/;
    const hidden = await until("the sealed roles", () => {
      const found = published()
        .map(text)
        .filter((op) => op.includes('"Private"'));
      return found.length > 0 && found;
    });
    for (const op of hidden) assert(!open.test(op), `private contents were sent: ${op.slice(0, 900)}`);
    // And this is what it looks like when contents are sent
    assert(
      published()
        .map(text)
        .some((op) => op.includes('"Public"') && open.test(op)),
      "nothing public was recognised",
    );
    assert(!outgoing.some((t) => /provide_role|recv_remote_signal/.test(t)), "a request to the host was readable");
  });

  await step("the joystick moves the player on a phone", async () => {
    const pad = (await olive.locator("#mobile-joystick").boundingBox())!;
    const before = await where(olive);
    await olive.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2);
    await olive.mouse.down();
    await olive.mouse.move(pad.x + pad.width / 2 + 40, pad.y + pad.height / 2);
    await sleep(500);
    await olive.mouse.up();
    const after = await where(olive);
    assert(
      after.x > before.x + 20 && Math.abs(after.y - before.y) < 15,
      `${JSON.stringify(before)} → ${JSON.stringify(after)}`,
    );
  });

  await step("a crewmate finishes a task, and it counts", async () => {
    const worker = crew.find((p) => p.page !== olive)!;
    const list = await hud(worker.page)
      .getByText(/Your tasks:/)
      .innerText();
    const task = TASKS.find((t) => list.includes(t.name))!;
    console.log(`  ${worker.name}: ${task.name}`);
    await walk(worker.page, task);
    await until("the console", () => button(worker.page, "use-task").isEnabled());
    await button(worker.page, "use-task").click();
    await snap(worker.page, "5-task");
    await winMiniGame(worker.page, task.id);
    await worker.page.locator("#hud s", { hasText: task.name }).waitFor();
    await sleep(3000); // It would come back off the list if the network had refused it
    assert.equal(await worker.page.locator("#hud s", { hasText: task.name }).count(), 1);
    assert.equal(
      await hud(worker.page)
        .getByText(/went wrong|refused|invalid/i)
        .count(),
      0,
    );
  });

  await step("the impostor's sabotage puts everyone's lights out, without saying who did it", async () => {
    await button(impostor.page, "sabotage").click();
    await everyone(({ page }) => hud(page).getByText("Lights are out!").waitFor({ timeout: 20_000 }));
    const cut = published().map((op) => JSON.stringify(op, (_, v: unknown) => (typeof v === "bigint" ? "" : v)));
    assert(!outgoing.some((t) => t.includes("host_cut_lights")), "the request was readable");
    assert(cut.length > 0);
  });

  let victim!: Player;
  await step("the impostor kills someone, whose own device records it", async () => {
    victim = crew.find((p) => p.page !== olive && p !== crew.find((c) => c.page !== olive))!;
    await walk(impostor.page, await where(victim.page), 25);
    await until("the kill button", () => button(impostor.page, "kill").isEnabled(), 40_000);
    await button(impostor.page, "kill").click();
    await hud(victim.page).getByText("GHOST").waitFor({ timeout: 20_000 });
    await snap(victim.page, "6-ghost");
  });

  await step("the body is reported, and the vote ejects the impostor", async () => {
    const finder = crew.find((p) => p !== victim)!;
    await walk(finder.page, await where(victim.page), 25);
    await until("the report button", () => button(finder.page, "report").isEnabled(), 30_000);
    await snap(finder.page, "7-body");
    await button(finder.page, "report").click();
    const alive = players.filter((p) => p !== victim);
    await Promise.all(alive.map(({ page }) => page.getByText("EMERGENCY MEETING").waitFor({ timeout: 30_000 })));
    await snap(olive, "8-meeting");
    const vote = async ({ page }: Player) => {
      const choice = page === impostor.page ? "Skip" : impostor.name;
      await page.locator('[data-act="commit-vote"]', { hasText: choice }).click();
      await page.getByText("Your vote is in").waitFor({ timeout: 20_000 });
    };
    // Closing the app between voting and the reveal mustn't lose the vote
    const first = alive.find((p) => p !== impostor && p.page !== olive)!;
    await vote(first);
    await first.page.reload();
    await rejoin(first.page);
    await first.page.getByText("Your vote is in").waitFor({ timeout: 20_000 });
    for (const player of alive) if (player !== first) await vote(player);
    await everyone(({ page }) => page.getByText("CREWMATES WIN").waitFor({ timeout: 90_000 }));
    await snap(olive, "9-result");
  });

  await step("the result matches the roles that were sealed", async () => {
    for (const { page } of players) {
      const row = page.locator("tr", { hasText: impostor.name });
      await row.getByText("IMPOSTOR").waitFor();
      assert.equal(await page.locator("table .tag.crew").count(), 3);
    }
  });

  await step("the same people play again", async () => {
    for (const { page } of players.slice(1)) await button(page, "play-again").click();
    await button(olive, "play-again").click();
    await everyone(({ page }) => page.getByText("GAME LOBBY").waitFor({ timeout: 200_000 }));
    await sees(olive, "4 / 4 players");
    await button(olive, "start").click();
    await everyone(({ page }) => hud(page).getByText("Identity Verified").waitFor({ timeout: 60_000 }));
  });

  await step("someone who closes the app comes back to their seat and role, even the host", async () => {
    for (const page of [bob, olive]) {
      const role = await isImpostor(page);
      await page.reload();
      await rejoin(page);
      await hud(page).getByText("Identity Verified").waitFor({ timeout: 60_000 });
      assert.equal(await isImpostor(page), role);
    }
    // The host still holds the sealed roles, so it can still hand them out
    await bob.reload();
    await rejoin(bob);
    await hud(bob).getByText("Identity Verified").waitFor({ timeout: 60_000 });
  });

  await step("a player moves to another phone mid-game, and can then host", async () => {
    const dan = players[3]!.page;
    const role = await isImpostor(dan);
    await dan.reload();
    await press(dan, "Settings and people");
    await press(dan, "Show recovery phrase");
    const words = await recoveryPhrase(dan);
    await dan.context().close();

    const phone = await openAs("dan-new", { id: 444, first_name: "Dan" }, PHONE);
    await press(phone, "I have a recovery phrase");
    await phone.getByLabel("Your 24 words").fill(words);
    await press(phone, "Restore");
    await sees(phone, "TRUST NO ONE");
    await phone.locator("#f-name").fill("Dan");
    await phone.locator("#f-code").fill(ROOM);
    await phone.locator("#f-code").blur();
    await rejoin(phone);
    await hud(phone).getByText("Identity Verified").waitFor({ timeout: 60_000 });
    assert.equal(await isImpostor(phone), role);

    await phone.reload();
    await press(phone, "Host Game");
    await phone.locator("#f-code").fill("SHIP-2");
    await phone.locator("#f-code").blur();
    await button(phone, "create").click({ timeout: 60_000 });
    await phone.getByText("GAME LOBBY").waitFor({ timeout: 60_000 });
    await sees(phone, "1 / 4 players");
  });
});
