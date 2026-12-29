/**
 * Plays a whole game of Battleship: one player on a touch screen, one with a mouse.
 * Needs the dev shell, a built hApp and gateway, and Google Chrome.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
  sent,
  snap,
  startServer,
  step,
  stopServer,
  until,
} from "../../miniapp/test/kit.ts";
import { formatCoordinate, shipCells, type ShipPlacement } from "../page/types.ts";

const OLIVE = { id: 111, first_name: "Olive" };
const BOB = { id: 222, first_name: "Bob" };
const PHONE = { hasTouch: true, isMobile: true };
const start = () =>
  startServer("battleship/server/main.ts", {
    BATTLESHIP_URL: "https://example.test",
    BATTLESHIP_BOT_TOKEN: "1:test",
    BATTLESHIP_PORT: String(port),
    BATTLESHIP_STATE: join(dir, "state"),
  });

type Cell = { row: number; col: number };

/** The middle of a cell, in page coordinates. */
async function at(page: Page, board: string, { row, col }: Cell): Promise<{ x: number; y: number }> {
  const canvas = page.locator(`#${board}`);
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const { cell, size } = await canvas.evaluate((c: HTMLCanvasElement) => ({
    cell: Number(c.dataset.cell),
    size: c.width / devicePixelRatio,
  }));
  const scale = box.width / size;
  const edge = size - cell * 10 - 2; // Room for the row letters and column numbers
  return { x: box.x + (edge + (col + 0.5) * cell) * scale, y: box.y + (edge + (row + 0.5) * cell) * scale };
}

const savedFleet = (page: Page, index = 0) =>
  page.evaluate((i) => {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("battleship:board:"));
    return (JSON.parse(localStorage.getItem(keys[i]!)!) as { ships: unknown }).ships;
  }, index) as Promise<ShipPlacement[]>;

const myTurn = (page: Page) => page.locator(".turn-banner.you").first().waitFor({ timeout: 90_000 });
const alertFor = (id: number, text: RegExp) =>
  until(`an alert like ${text}`, () => sent.find((m) => m.chat_id === id && text.test(m.text)));

await main(async () => {
  await start();
  const olive = await openAs("olive", OLIVE, PHONE);
  let bob = await openAs("bob", BOB);

  await step("both players join, and see each other", async () => {
    await join_(olive, "Olive");
    await sees(olive, "No games yet");
    await join_(bob, "Bob");
    await press(olive, "Settings");
    await press(olive, "People");
    await sees(olive, "Asking to join");
    await press(olive, "Approve");
    await sees(bob, "Olive");
    await press(olive, "Back");
    await press(olive, "Back");
    await sees(olive, "Bob");
    await snap(olive, "1-lobby");
  });

  await step("a challenge reaches someone who's away", async () => {
    await bob.context().close();
    await sleep(21_000);
    await press(olive, "Challenge");
    await sees(olive, "Position your fleet");
    await alertFor(BOB.id, /Olive challenged you/);
    bob = await openAs("bob", BOB);
    await sees(bob, "Olive challenged you");
    await press(bob, "Play");
    await sees(bob, "Position your fleet");
  });

  await step("ships can be moved, turned, and never overlap", async () => {
    const canvas = bob.locator("#setup-board");
    await until("the board to be drawn", () => canvas.getAttribute("data-cell"));
    const before = await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL());
    for (let i = 0; i < 12; i++) {
      const from = await at(bob, "setup-board", { row: i % 10, col: (i * 3) % 10 });
      const to = await at(bob, "setup-board", { row: (i * 7) % 10, col: (i * 5) % 10 });
      await bob.mouse.move(from.x, from.y);
      await bob.mouse.down();
      if (i % 3) await bob.mouse.move(to.x, to.y, { steps: 4 });
      await bob.mouse.up();
    }
    assert.notEqual(await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL()), before);
    assert(await bob.locator("#commit").isEnabled()); // Still five legal ships
    for (let i = 0; i < 6; i++) {
      const cell = await at(olive, "setup-board", { row: i, col: i });
      await olive.touchscreen.tap(cell.x, cell.y);
    }
    assert(await olive.locator("#commit").isEnabled());
    await snap(olive, "2-placing");
  });

  await step("both lock in, without giving anything away", async () => {
    await press(bob, "Lock in board");
    await sees(bob, /locked in/i);
    await press(olive, "Lock in board");
    await myTurn(olive);
    const salt = await olive.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith("battleship:board:"))!;
      return (JSON.parse(localStorage.getItem(key)!) as { salt: number[] }).salt;
    });
    assert(!outgoing.some((data) => data.includes("horizontal") || data.includes(salt.join(","))));
  });

  const bobShips = await savedFleet(bob);
  const oliveShips = await savedFleet(olive);
  const targets = bobShips.flatMap((ship) => shipCells(ship)!);
  const taken = new Set(oliveShips.flatMap((ship) => shipCells(ship)!).map((c) => `${c.row},${c.col}`));
  const misses = Array.from({ length: 100 }, (_, i) => ({ row: Math.floor(i / 10), col: i % 10 })).filter(
    (c) => !taken.has(`${c.row},${c.col}`),
  );

  const oliveFires = async (cell: Cell) => {
    await myTurn(olive);
    const { x, y } = await at(olive, "target-board", cell);
    await olive.touchscreen.tap(x, y);
    await press(olive, `Fire at ${formatCoordinate(cell.row, cell.col)}`);
  };
  const bobFires = async (cell: Cell) => {
    await myTurn(bob);
    const { x, y } = await at(bob, "target-board", cell);
    await bob.mouse.click(x, y);
  };

  await step("a tap only aims; firing takes a second press", async () => {
    const { x, y } = await at(olive, "target-board", targets[0]!);
    await olive.touchscreen.tap(x, y);
    await sees(olive, `Fire at ${formatCoordinate(targets[0]!.row, targets[0]!.col)}`);
    await sleep(3500);
    assert.match(await olive.locator("#target-meta").innerText(), /0 hits · 0 misses/);
    await snap(olive, "3-aiming");
  });

  await step("shots are answered with the truth", async () => {
    await oliveFires(targets[0]!);
    await sees(olive, /1 hit · 0 misses/);
    await bobFires(misses[0]!);
    await sees(bob, /0 hits · 1 miss\b/);
  });

  await step("a player who's away is told it's their turn, and the shot waits for them", async () => {
    await bob.context().close();
    await sleep(21_000);
    await oliveFires(targets[1]!);
    const cell = formatCoordinate(targets[1]!.row, targets[1]!.col);
    await alertFor(BOB.id, new RegExp(`Olive fired at ${cell}\\. `));
    assert.match(await olive.locator("#target-meta").innerText(), /1 hit/);
    bob = await openAs("bob", BOB);
    await sees(olive, /2 hits · 0 misses/); // Answered from Bob's lobby, before he opens the game
    await press(bob, "Play");
    await myTurn(bob);
  });

  await step("a player can change phones mid-game", async () => {
    await press(bob, "Settings");
    await press(bob, "Show recovery phrase");
    const phrase = await recoveryPhrase(bob);
    await bob.context().close();
    bob = await openAs("bob-new-phone", BOB);
    await press(bob, "I have a recovery phrase");
    await bob.getByLabel("Your 24 words").fill(phrase);
    await press(bob, "Restore");
    await press(bob, "Play");
    await bobFires(misses[1]!);
    assert.deepEqual(await savedFleet(bob), bobShips); // Recovered from the encrypted copy
  });

  await step("the game survives a server restart", async () => {
    await stopServer();
    await start();
    await oliveFires(targets[2]!);
    await sees(olive, /3 hits/);
  });

  await step("they play to the end", async () => {
    for (let i = 3; i < targets.length; i++) {
      await bobFires(misses[i - 1]!);
      await oliveFires(targets[i]!);
      if (i === 9) await snap(olive, "4-midgame");
    }
    await sees(olive, /Victory/);
    await sees(bob, /Defeat/);
  });

  await step("both boards are opened and proved fair", async () => {
    await press(olive, "Reveal my board");
    await press(bob, "Reveal my board");
    for (const page of [olive, bob]) await sees(page, "Board Cryptographically Verified");
    await sees(olive, /Both revealed fleets match/);
    await snap(olive, "5-result");
    await press(olive, "Back to Lobby");
    await sees(olive, "You won");
    await snap(olive, "6-finished");
  });

  await step("a rematch can start straight away", async () => {
    await press(bob, "Rematch");
    await sees(bob, "Position your fleet");
    await sees(olive, "Bob challenged you");
  });

  assert(readFileSync(join(dir, "state/members.json"), "utf8").includes("Bob"));
});
