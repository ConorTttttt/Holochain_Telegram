/**
 * The game's calls to Holochain, which runs inside this page. Each game is its own
 * network. Where the desktop version calls another player's conductor directly, this asks their page.
 */
import { decodeHashFromBase64, type AgentPubKey } from "@holochain/client";
import type { Cell, Conductor, Keys } from "../../miniapp/page/conductor";
import { Live } from "./live";
import { ASK_HOST, hostOf, mayAsk } from "./remote";

export type Signal =
  | { kind: "your_role"; seat: number; role: number }
  | { kind: "you_died"; killer: AgentPubKey }
  | { kind: string; [k: string]: unknown };

const PING_TIMEOUT_MS = 4500;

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

export class Hc {
  private readonly games = new Map<string, Promise<Cell>>();
  private readonly opened = new Map<string, Cell>();
  private readonly closed = new Set<string>();
  private current: string | null = null;
  readonly myPubKey: AgentPubKey;

  private constructor(
    private readonly conductor: Conductor,
    readonly live: Live,
    private readonly restored: boolean,
    onSignal: (signal: Signal) => void,
  ) {
    this.myPubKey = decodeHashFromBase64(conductor.agent);
    conductor.onLocalSignal((dna, signal) => {
      if (this.isCurrent(dna)) onSignal(signal as Signal);
    });
    conductor.onRemoteSignal((dna, to, signal) => {
      const seed = [...this.opened].find(([, cell]) => cell.dna === dna)?.[0];
      if (!seed) return;
      const delivered =
        to === conductor.agent
          ? this.run(seed, "recv_remote_signal", signal)
          : live.ask(to, seed, "recv_remote_signal", signal);
      delivered.catch((err) => console.warn("A message didn't get through:", err));
    });
    live.onAsk = async (from, seed, fn, input) => {
      if (!mayAsk(fn)) throw new Error("Not allowed");
      const cell = this.opened.get(seed);
      if (!cell) throw new Error("That game isn't open here");
      return restoreHashes(await cell.call(fn, input, from));
    };
  }

  /** `restored` means this identity came from another device, which may have left games behind. */
  static async connect(
    conductor: Conductor,
    keys: Keys,
    network: string,
    restored: boolean,
    onSignal: (signal: Signal) => void,
  ): Promise<Hc> {
    return new Hc(conductor, await Live.start(keys, conductor.agent, conductor.dna, network), restored, onSignal);
  }

  async useLobby(seed: string): Promise<void> {
    await this.open(seed);
    this.current = seed;
  }

  /** Gets a game's network ready ahead of time, since that can take a while. */
  async prepare(seed: string): Promise<void> {
    await this.open(seed);
  }

  call<T = unknown>(fn: string, payload: unknown = null): Promise<T> {
    if (!this.current) return Promise.reject(new Error("no lobby selected"));
    return this.callOn<T>(this.current, fn, payload);
  }

  /** The group's shared network, which lists the rooms. */
  async callBase<T = unknown>(fn: string, payload: unknown = null): Promise<T> {
    return restoreHashes(await this.conductor.call(fn, payload)) as T;
  }

  async callOn<T = unknown>(seed: string, fn: string, payload: unknown = null): Promise<T> {
    await this.open(seed);
    const host = hostOf(seed);
    if (host === this.conductor.agent) return this.run<T>(seed, fn, payload);

    if (fn === "request_role") {
      const leaf = await this.live.ask<object | null>(host, seed, "provide_role", null);
      return (leaf && (await this.run(seed, "accept_role", leaf))) as T;
    }
    if (fn === "kill") {
      const leaf = await this.live.ask<object | null>(host, seed, "provide_role", null);
      if (!leaf) throw new Error("Roles haven't been dealt yet");
      return this.run<T>(seed, "kill_with_leaf", { target: payload, leaf });
    }
    if (fn === "my_tasks") return this.live.ask<T>(host, seed, "provide_tasks", null);
    if (fn === "host_online") {
      return this.live.ask(host, seed, "ping", null, PING_TIMEOUT_MS).then(() => true as T);
    }
    if (ASK_HOST[fn]) return this.live.ask<T>(host, seed, ASK_HOST[fn], payload);
    return this.run<T>(seed, fn, payload);
  }

  isClosed(seed: string): boolean {
    return this.closed.has(seed);
  }

  /** Removes a finished game from this device. */
  async closeLobby(seed: string): Promise<void> {
    const cell = this.opened.get(seed);
    if (!cell || this.closed.has(seed)) return;
    this.closed.add(seed);
    this.opened.delete(seed);
    this.games.delete(seed);
    await cell.forget();
  }

  /** Sends anything the gateway hasn't accepted yet. */
  async retryPublishing(): Promise<void> {
    for (const cell of this.opened.values()) await this.conductor.retryPublishing(cell.dna);
  }

  private isCurrent(dna: string): boolean {
    return this.current !== null && this.opened.get(this.current)?.dna === dna;
  }

  private async run<T>(seed: string, fn: string, payload: unknown): Promise<T> {
    return restoreHashes(await (await this.open(seed)).call(fn, payload)) as T;
  }

  private open(seed: string): Promise<Cell> {
    let game = this.games.get(seed);
    if (!game) {
      game = this.start(seed);
      this.games.set(seed, game);
      game.catch(() => this.games.delete(seed));
    }
    return game;
  }

  private async start(seed: string): Promise<Cell> {
    const landmark = await this.live.prepare(seed);
    const { cell, isNew } = await this.conductor.join(seed);
    await cell.reach(landmark);
    // Writing before an earlier history is back would split it in two
    if (isNew && this.restored) await cell.recover();
    this.opened.set(seed, cell);
    return cell;
  }
}
