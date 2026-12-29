/**
 * Where everyone is, sent straight between players' pages about ten times a second.
 * It isn't recorded or checked. Meeting chat uses the same route.
 */
import type { Live } from "./live";

export type Pos = { hc: string; x: number; y: number; t: number; h?: boolean }; // h: hidden in a vent
export type Packet = { k: string };
type Moved = { x: number; y: number; h?: boolean };

const SEND_MS = 100;
/** Standing still, a reminder now and then shows we're still here. */
const STILL_MS = 700;
const FORGET_MS = 5000;
/** Farther than this is a jump, such as a vent or a new round, not a walk. */
const JUMP = 120;

const isMove = (data: unknown): data is Moved =>
  Number.isFinite((data as Moved | null)?.x) && Number.isFinite((data as Moved | null)?.y);

export class Movement {
  /** Smoothed for drawing. `t` is when we last heard from them, by our own clock. */
  readonly positions = new Map<string, Pos>();
  self: Pos;
  onPacket: ((data: Packet, from: string) => void) | null = null;
  private readonly targets = new Map<string, { x: number; y: number }>();
  private readonly timer: ReturnType<typeof setInterval>;
  private lastSent = "";
  private lastSentAt = 0;

  constructor(
    private readonly live: Live,
    private readonly game: string,
    me: string,
    spawn: { x: number; y: number },
  ) {
    this.self = { hc: me, ...spawn, t: 0 };
    live.onShout = (from, which, data) => {
      if (which !== this.game) return;
      if (isMove(data)) this.heard(from, data);
      else if (typeof (data as Packet | null)?.k === "string") this.onPacket?.(data as Packet, from);
    };
    this.timer = setInterval(() => this.broadcast(), SEND_MS);
  }

  setPos(x: number, y: number): void {
    this.self.x = x;
    this.self.y = y;
  }

  /** Hiding in a vent: other players stop drawing me. */
  setHidden(hidden: boolean): void {
    this.self.h = hidden;
  }

  relayUp(): boolean {
    return this.live.connected;
  }

  liveKeys(maxAgeMs: number): string[] {
    const now = Date.now();
    return [...this.positions.values()].filter((p) => now - p.t < maxAgeMs).map((p) => p.hc);
  }

  sendJson(data: Packet): void {
    this.live.shout(this.game, data);
  }

  /** Moves everyone's dot a little closer to where they really are. Call once per frame. */
  smooth(): void {
    for (const [who, target] of this.targets) {
      const shown = this.positions.get(who);
      if (!shown) continue;
      const far = Math.hypot(target.x - shown.x, target.y - shown.y) > JUMP;
      shown.x += (target.x - shown.x) * (far ? 1 : 0.25);
      shown.y += (target.y - shown.y) * (far ? 1 : 0.25);
    }
  }

  shutdown(): void {
    clearInterval(this.timer);
  }

  private heard(from: string, { x, y, h }: Moved): void {
    const shown = this.positions.get(from);
    this.positions.set(from, { hc: from, x: shown?.x ?? x, y: shown?.y ?? y, h: h === true, t: Date.now() });
    this.targets.set(from, { x, y });
  }

  private broadcast(): void {
    const now = Date.now();
    const { x, y, h } = this.self;
    const move: Moved = { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, ...(h && { h }) };
    const text = JSON.stringify(move);
    if (text !== this.lastSent || now - this.lastSentAt >= STILL_MS) {
      this.live.shout(this.game, move);
      this.lastSent = text;
      this.lastSentAt = now;
    }
    for (const [who, p] of this.positions) {
      if (now - p.t > FORGET_MS) {
        this.positions.delete(who);
        this.targets.delete(who);
      }
    }
  }
}
