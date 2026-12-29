/**
 * Private messages between players' pages, for what can't wait for the network or
 * can't go on it: roles, kills, movement and chat. The server that passes them on can't read them.
 *
 * Two kinds:
 * - Sealed: for one person, encrypted and authenticated with both players' identity
 *   keys. Roles, kills and requests to the host travel this way.
 * - Shouted: for everyone in the game, encrypted once with a key made for this visit,
 *   which each player gets sealed. Movement and chat travel this way.
 *
 * Every visit picks a random session number. A sealed message names both sides' sessions
 * and counts up, so an old one can't be passed off as new.
 */
import { decodeHashFromBase64, encodeHashToBase64 } from "@holochain/client";
import sodium from "libsodium-wrappers";
import { rawKey, type Keys } from "../../miniapp/page/conductor";
import { open, seal } from "../../miniapp/page/sealing";
import { liveChallenge } from "./challenge";

const SEALED = 0;
const SHOUTED = 1;
const NONCE = 24;
const KEY_BYTES = 39;
const ASK_AGAIN_MS = 3000;
const GREET_MS = 1500;

type Body =
  | { type: "hello"; key: string; known: boolean }
  | { type: "ask"; id: string; game: string; fn: string; input: unknown }
  | { type: "answer"; id: string; result?: unknown; error?: string };
type Sealed = { from: string; to: string | null; count: number; body: Body };
type Peer = { session: string; key: Uint8Array; sealed: number; shouted: number };
type Prepared = { landmark?: string; error?: string };
type Shout = { count: number; game: string; data: unknown };

/** Lets byte arrays survive JSON. */
const pack = (value: unknown) =>
  JSON.stringify(value, (_, v: unknown) => (v instanceof Uint8Array ? { $bytes: sodium.to_base64(v) } : v));
const unpack = (text: string): unknown =>
  JSON.parse(text, (_, v: { $bytes?: unknown } | null) =>
    typeof v?.$bytes === "string" ? sodium.from_base64(v.$bytes) : v,
  );

export class Live {
  /** Runs a request from another player, whose key has been checked. */
  onAsk: (from: string, game: string, fn: string, input: unknown) => Promise<unknown> = () =>
    Promise.reject(new Error("Not ready"));
  onShout: (from: string, game: string, data: unknown) => void = () => {};

  private socket: WebSocket | undefined;
  private ready = false;
  private count = 0;
  private readonly session: string;
  private readonly shoutKey: Uint8Array;
  private readonly peers = new Map<string, Peer>();
  /** Everyone in the current game, whether or not they've answered yet. */
  private wanted: string[] = [];
  private readonly waiting = new Map<string, (answer: Extract<Body, { type: "answer" }>) => void>();
  private readonly preparing = new Map<number, (answer: Prepared) => void>();
  /** Answers already given, so a repeated request isn't carried out twice. */
  private readonly answered = new Map<string, Promise<Body>>();
  private arrivals: Promise<void> = Promise.resolve();

  private constructor(
    private readonly keys: Keys,
    private readonly me: string,
    private readonly network: string,
    private readonly signInTo: string,
  ) {
    this.session = sodium.to_hex(sodium.randombytes_buf(16));
    this.shoutKey = sodium.crypto_secretbox_keygen();
  }

  static async start(keys: Keys, me: string, dna: string, network: string): Promise<Live> {
    await sodium.ready;
    const live = new Live(keys, me, dna, network);
    live.connect();
    setInterval(() => live.greetMissing(), GREET_MS);
    return live;
  }

  get connected(): boolean {
    return this.ready;
  }

  /** Whether this player has answered since they, and we, last opened the app. */
  knows(agent: string): boolean {
    return this.peers.has(agent);
  }

  setPlayers(agents: string[]): void {
    const wanted = agents.filter((a) => a !== this.me);
    if (wanted.join() === this.wanted.join()) return;
    this.wanted = wanted;
    this.greetMissing();
  }

  /** Has the server get a game's network running. Gives the address of something that's on it from the start. */
  async prepare(seed: string): Promise<string> {
    await this.untilReady();
    const id = ++this.count;
    const { landmark, error } = await new Promise<Prepared>((done) => {
      const timer = setTimeout(() => done({ error: "The game's network took too long to start" }), 200_000);
      this.preparing.set(id, (answer) => (clearTimeout(timer), done(answer)));
      this.socket!.send(JSON.stringify({ type: "prepare", id, seed }));
    });
    this.preparing.delete(id);
    if (!landmark) throw new Error(error ?? "The game's network didn't start");
    return landmark;
  }

  /** Asks another player's page to do something, repeating until it answers. */
  async ask<T>(agent: string, game: string, fn: string, input: unknown, timeoutMs = 12_000): Promise<T> {
    const id = sodium.to_hex(sodium.randombytes_buf(8));
    const answered = new Promise<Extract<Body, { type: "answer" }>>((done) => this.waiting.set(id, done));
    const send = () => {
      if (this.peers.has(agent)) void this.seal(agent, { type: "ask", id, game, fn, input });
      else void this.greet(agent);
    };
    send();
    // Often the greeting is all that was missing, so check again soon
    let sent = this.peers.has(agent);
    let since = Date.now();
    const repeat = setInterval(() => {
      if ((!sent && this.peers.has(agent)) || Date.now() - since > ASK_AGAIN_MS) {
        sent = this.peers.has(agent);
        since = Date.now();
        send();
      }
    }, 100);
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, fail) => {
        giveUp = setTimeout(() => fail(new Error("Connection problem: they didn't answer")), timeoutMs);
      });
      const answer = await Promise.race([answered, late]);
      if (answer.error !== undefined) throw new Error(answer.error);
      return answer.result as T;
    } finally {
      clearInterval(repeat);
      clearTimeout(giveUp);
      this.waiting.delete(id);
    }
  }

  /** Sends to everyone in the game who can hear. Nothing is repeated. */
  shout(game: string, data: unknown): void {
    const to = this.wanted.filter((a) => this.peers.has(a));
    if (!to.length || !this.ready) return;
    const nonce = sodium.randombytes_buf(NONCE);
    const text = pack({ count: ++this.count, game, data } satisfies Shout);
    const cipher = sodium.crypto_secretbox_easy(text, nonce, this.shoutKey);
    this.transmit(to, Uint8Array.from([SHOUTED, ...nonce, ...cipher]));
  }

  // --- The connection ---

  private connect(): void {
    const address = new URL("live", location.href);
    address.protocol = address.protocol.replace("http", "ws");
    const socket = new WebSocket(address);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onmessage = ({ data }) => {
      if (typeof data === "string") void this.fromServer(JSON.parse(data) as Record<string, unknown>);
      // One at a time, so messages are opened in the order they were sent
      else this.arrivals = this.arrivals.then(() => this.receive(new Uint8Array(data as ArrayBuffer)));
    };
    socket.onclose = () => {
      this.ready = false;
      for (const done of this.preparing.values()) done({ error: "Connection problem. Please try again." });
      setTimeout(() => this.connect(), 1500);
    };
  }

  private async fromServer(message: Record<string, unknown>): Promise<void> {
    if (message.type === "challenge") {
      const text = new TextEncoder().encode(liveChallenge(this.signInTo, String(message.nonce)));
      const signature = await this.keys.lair.signByPubKey(rawKey(this.me) as never, text);
      this.socket?.send(
        JSON.stringify({
          type: "sign-in",
          agent: this.me,
          signature: sodium.to_base64(signature, sodium.base64_variants.ORIGINAL),
        }),
      );
    } else if (message.type === "ready") {
      this.ready = true;
      this.greetMissing();
    } else if (message.type === "prepared") {
      this.preparing.get(Number(message.id))?.(message as Prepared);
    }
  }

  private async untilReady(): Promise<void> {
    for (const end = Date.now() + 20_000; !this.ready; await new Promise((done) => setTimeout(done, 100))) {
      if (Date.now() > end) throw new Error("Connection problem. Please try again.");
    }
  }

  private transmit(to: string[], message: Uint8Array): void {
    if (!this.ready) return;
    const frame = new Uint8Array(1 + to.length * KEY_BYTES + message.length);
    frame[0] = to.length;
    to.forEach((agent, i) => frame.set(decodeHashFromBase64(agent), 1 + i * KEY_BYTES));
    frame.set(message, 1 + to.length * KEY_BYTES);
    this.socket!.send(frame);
  }

  // --- Sealed messages ---

  private greetMissing(): void {
    if (!this.ready) return;
    for (const agent of this.wanted) if (!this.peers.has(agent)) void this.greet(agent);
  }

  /** `session` is theirs, if they've just told us. They only believe a greeting that names it. */
  private greet(agent: string, session: string | null = null): Promise<void> {
    const known = session !== null && this.peers.get(agent)?.session === session;
    return this.seal(agent, { type: "hello", key: sodium.to_base64(this.shoutKey), known }, session);
  }

  private async seal(to: string, body: Body, session = this.peers.get(to)?.session ?? null): Promise<void> {
    const text = pack({ from: this.session, to: session, count: ++this.count, body } satisfies Sealed);
    try {
      const sealed = await seal(this.keys.lair, { network: this.network, from: this.me, to, text });
      this.transmit([to], Uint8Array.from([SEALED, ...sealed]));
    } catch (err) {
      console.warn("Couldn't send a message:", err);
    }
  }

  private async receive(frame: Uint8Array): Promise<void> {
    const from = encodeHashToBase64(frame.slice(0, KEY_BYTES));
    const message = frame.slice(KEY_BYTES + 1);
    try {
      if (frame[KEY_BYTES] === SHOUTED) this.hear(from, message);
      else if (frame[KEY_BYTES] === SEALED) await this.unseal(from, message);
    } catch (err) {
      console.warn("Ignored a message that couldn't be opened:", err);
    }
  }

  private hear(from: string, message: Uint8Array): void {
    const peer = this.peers.get(from);
    if (!peer) return;
    const text = sodium.crypto_secretbox_open_easy(message.slice(NONCE), message.slice(0, NONCE), peer.key, "text");
    const { count, game, data } = unpack(text) as Shout;
    if (count <= peer.shouted) return;
    peer.shouted = count;
    this.onShout(from, game, data);
  }

  private async unseal(from: string, message: Uint8Array): Promise<void> {
    const text = await open(this.keys.lair, this.me, { network: this.network, from, to: this.me }, message);
    const { from: session, to, count, body } = unpack(text) as Sealed;
    if (to !== this.session) {
      // Meant for an earlier visit, or they don't know about this one. Nothing in it is acted on.
      return this.greet(from, session);
    }
    const peer = this.peers.get(from);
    if (body.type === "hello") {
      if (peer?.session !== session) {
        this.peers.set(from, { session, key: sodium.from_base64(body.key), sealed: count, shouted: 0 });
      }
      if (!body.known) await this.greet(from, session);
      return;
    }
    if (!peer || peer.session !== session || count <= peer.sealed) return;
    peer.sealed = count;
    if (body.type === "answer") this.waiting.get(body.id)?.(body);
    // Not awaited: carrying it out can take a while, and may itself need an answer
    else void this.carryOut(from, body);
  }

  private async carryOut(from: string, { id, game, fn, input }: Extract<Body, { type: "ask" }>): Promise<void> {
    const key = `${from}:${id}`;
    let answer = this.answered.get(key);
    if (!answer) {
      answer = this.onAsk(from, game, fn, input).then(
        (result): Body => ({ type: "answer", id, result }),
        (err: unknown): Body => ({ type: "answer", id, error: err instanceof Error ? err.message : String(err) }),
      );
      this.answered.set(key, answer);
      setTimeout(() => this.answered.delete(key), 120_000);
    }
    await this.seal(from, await answer);
  }
}
