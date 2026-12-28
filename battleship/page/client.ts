/**
 * The game's calls to Holochain, which runs inside this page.
 *
 * `computeBoardHash` must produce byte-for-byte the same digest as
 * `compute_board_hash` in the integrity zome. If the two ever disagree, every
 * honest reveal looks like cheating. The encoding is documented in both places
 * and deliberately kept trivial.
 */

import { decodeHashFromBase64, encodeHashToBase64, type ActionHash, type AgentPubKey } from "@holochain/client";
import type { Conductor, Keys } from "../../miniapp/page/conductor";
import { open, seal } from "../../miniapp/page/sealing";
import type { SecretBoard } from "./game-state";
import {
  FLEET,
  GRID_SIZE,
  SALT_LEN,
  shipTag,
  type BattleshipSignal,
  type GameState,
  type GameVerification,
  type RevealedBoard,
  type ShipPlacement,
} from "./types";

/**
 * Canonical commitment preimage: the five ships sorted by their stable tag,
 * each as `[tag, row, col, horizontal]`, followed by the salt.
 *
 * Sorting means the same board committed in a different order yields the same
 * digest. The fixed byte layout, rather than JSON, is what lets Rust and
 * TypeScript agree without depending on two JSON encoders matching.
 */
export function boardPreimage(ships: ShipPlacement[], salt: Uint8Array): Uint8Array {
  const sorted = [...ships].sort((a, b) => shipTag(a.shipType) - shipTag(b.shipType));
  const bytes = new Uint8Array(sorted.length * 4 + salt.length);
  let i = 0;
  for (const ship of sorted) {
    bytes[i++] = shipTag(ship.shipType);
    bytes[i++] = ship.row;
    bytes[i++] = ship.col;
    bytes[i++] = ship.horizontal ? 1 : 0;
  }
  bytes.set(salt, i);
  return bytes;
}

/** SHA-256 of the canonical preimage. Matches `compute_board_hash` in Rust. */
export async function computeBoardHash(ships: ShipPlacement[], salt: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", boardPreimage(ships, salt) as unknown as BufferSource);
  return new Uint8Array(digest);
}

/** A fresh 32-byte salt. Keep it: without it the reveal cannot be opened. */
export function randomSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SALT_LEN));
}

export function toHex(bytes: Uint8Array | number[]): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Hashes arrive as plain number arrays, so turn anything shaped like one back into bytes. */
function restoreHashes(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.length === 39 && value[0] === 132 ? Uint8Array.from(value as number[]) : value.map(restoreHashes);
  }
  if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, restoreHashes(inner)]));
  }
  return value;
}

export class BattleshipClient {
  readonly myPubKey: AgentPubKey;
  private handler: (signal: BattleshipSignal) => void = () => {};
  /** The last state seen of each game, to notice what changed. */
  private readonly before = new Map<string, GameState>();

  constructor(
    private readonly conductor: Conductor,
    private readonly keys: Keys,
  ) {
    this.myPubKey = decodeHashFromBase64(conductor.agent);
  }

  key(agent: string): AgentPubKey {
    return decodeHashFromBase64(agent);
  }

  /** Reports changes found by `watchGameState`. */
  onSignal(handler: (signal: BattleshipSignal) => void): void {
    this.handler = handler;
  }

  private async call<T>(fn: string, payload: unknown): Promise<T> {
    return restoreHashes(await this.conductor.call(fn, payload)) as T;
  }

  createGameInvite(guest: AgentPubKey): Promise<ActionHash> {
    return this.call("create_game_invite", guest);
  }

  /** Publishes the board's fingerprint, with a copy of the board that only this player can open. */
  async commitBoard(gameHash: ActionHash, boardHash: Uint8Array, board: SecretBoard): Promise<ActionHash> {
    const text = JSON.stringify({
      game: encodeHashToBase64(gameHash),
      ships: board.ships,
      salt: Array.from(board.salt),
    });
    const backup = await seal(this.keys.lair, { ...this.selfEnvelope(), text });
    return this.call("commit_board", { gameHash, boardHash: Array.from(boardHash), backup });
  }

  async openBackup(gameHash: ActionHash): Promise<SecretBoard | null> {
    const backup = await this.call<number[] | null>("get_my_backup", gameHash);
    if (!backup) return null;
    const text = await open(this.keys.lair, this.conductor.agent, this.selfEnvelope(), Uint8Array.from(backup));
    const board = JSON.parse(text) as { game: string; ships: ShipPlacement[]; salt: number[] };
    if (board.game !== encodeHashToBase64(gameHash)) throw new Error("The saved board belongs to another game");
    return { ships: board.ships, salt: Uint8Array.from(board.salt) };
  }

  private selfEnvelope() {
    return { network: this.conductor.dna, from: this.conductor.agent, to: this.conductor.agent };
  }

  fireShot(gameHash: ActionHash, coordinate: string): Promise<ActionHash> {
    return this.call("fire_shot", { gameHash, coordinate });
  }

  /**
   * Answer a shot from a board held locally. The fleet only goes to the
   * Holochain running in this page, never to the network or the opponent.
   */
  answerShotWithBoard(shotHash: ActionHash, ships: ShipPlacement[]): Promise<ActionHash> {
    return this.call("answer_shot_with_board", { shotHash, ships });
  }

  revealBoard(gameHash: ActionHash, ships: ShipPlacement[], salt: Uint8Array): Promise<ActionHash> {
    return this.call("reveal_board", { gameHash, ships, salt: Array.from(salt) });
  }

  getGameState(gameHash: ActionHash): Promise<GameState> {
    return this.call("get_game_state", gameHash);
  }

  /** Reads the game that's on screen, and reports what changed since last time. */
  async watchGameState(gameHash: ActionHash): Promise<GameState> {
    const id = encodeHashToBase64(gameHash);
    const state = await this.getGameState(gameHash);
    const before = this.before.get(id);
    this.before.set(id, state);
    if (before) this.reportChanges(before, state);
    return state;
  }

  private reportChanges(before: GameState, now: GameState): void {
    const { gameHash } = now;
    const amHost = encodeHashToBase64(now.host) === this.conductor.agent;
    const mine = (s: GameState) => (amHost ? s.hostShots : s.guestShots);
    const theirs = (s: GameState) => (amHost ? s.guestShots : s.hostShots);

    for (const shot of mine(now)) {
      const old = mine(before).find((s) => s.coordinate === shot.coordinate);
      if (shot.hit !== null && (!old || old.hit === null)) {
        this.handler({ type: "shotResultReceived", gameHash, shotHash: shot.shotHash, hit: shot.hit });
      }
    }
    for (const shot of theirs(now)) {
      if (!theirs(before).some((s) => s.coordinate === shot.coordinate)) {
        this.handler({ type: "shotFired", gameHash, shotHash: shot.shotHash, coordinate: shot.coordinate });
      }
    }
    if (now.winner && !before.winner) this.handler({ type: "gameOver", gameHash, winner: now.winner });
    const revealed = (s: GameState) => (amHost ? s.guestRevealed : s.hostRevealed);
    if (revealed(now) && !revealed(before)) {
      this.handler({ type: "boardRevealed", gameHash, revealer: amHost ? now.guest : now.host });
    }
  }

  getMyGames(): Promise<ActionHash[]> {
    return this.call("get_my_games", null);
  }

  verifyGame(gameHash: ActionHash): Promise<GameVerification> {
    return this.call("verify_game", gameHash);
  }

  /** Boards opened so far. Until someone reveals, the ships aren't on the network at all. */
  getReveals(gameHash: ActionHash): Promise<RevealedBoard[]> {
    return this.call("get_reveals", gameHash);
  }
}

/**
 * A random legal fleet, used by the "shuffle" button during setup.
 *
 * Rejection sampling: try random placements, restart on a dead end. With only
 * 17 cells on a 100-cell grid this terminates almost immediately.
 */
export function randomFleet(): ShipPlacement[] {
  for (let attempt = 0; attempt < 500; attempt++) {
    const ships: ShipPlacement[] = [];
    const taken = new Set<string>();
    let ok = true;

    for (const { type, size } of FLEET) {
      let placed = false;
      for (let tries = 0; tries < 200 && !placed; tries++) {
        const horizontal = Math.random() < 0.5;
        const maxRow = horizontal ? GRID_SIZE : GRID_SIZE - size + 1;
        const maxCol = horizontal ? GRID_SIZE - size + 1 : GRID_SIZE;
        const row = Math.floor(Math.random() * maxRow);
        const col = Math.floor(Math.random() * maxCol);

        const cells: string[] = [];
        for (let s = 0; s < size; s++) {
          cells.push(horizontal ? `${row},${col + s}` : `${row + s},${col}`);
        }
        if (cells.some((c) => taken.has(c))) continue;

        cells.forEach((c) => taken.add(c));
        ships.push({ shipType: type, row, col, horizontal });
        placed = true;
      }
      if (!placed) {
        ok = false;
        break;
      }
    }
    if (ok) return ships;
  }
  throw new Error("could not generate a random fleet");
}
