import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { TelegramUser } from "./telegram.ts";

export type Person = { agent: string; name: string; telegram: TelegramUser | null };
type Saved = { waiting: Person[]; approved: Person[] };

const MAX_WAITING = 20;

/** Who may use the gateway. The gateway itself forgets on restart, so this list is the record. */
export class Members {
  private saved: Saved;

  constructor(
    private readonly file: string,
    private readonly gateway: { url: string; adminSecret: string },
  ) {
    this.saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : { waiting: [], approved: [] };
  }

  get waiting(): readonly Person[] {
    return this.saved.waiting;
  }

  get approved(): readonly Person[] {
    return this.saved.approved;
  }

  isApproved(agent: string): boolean {
    return this.saved.approved.some((p) => p.agent === agent);
  }

  isWaiting(agent: string): boolean {
    return this.saved.waiting.some((p) => p.agent === agent);
  }

  /** Tells a freshly started gateway about everyone. */
  async admitAll(): Promise<void> {
    for (const person of this.saved.approved) await this.admit(person);
  }

  ask(person: Person): void {
    if (this.isApproved(person.agent) || this.isWaiting(person.agent)) return;
    if (this.saved.waiting.length >= MAX_WAITING) throw new Error("Too many people are waiting. Try again later.");
    this.saved.waiting.push(person);
    this.save();
  }

  async approve(agent: string): Promise<void> {
    const person = this.saved.waiting.find((p) => p.agent === agent);
    if (!person) return;
    await this.admit(person);
    this.saved = {
      waiting: this.saved.waiting.filter((p) => p !== person),
      approved: [...this.saved.approved, person],
    };
    this.save();
  }

  decline(agent: string): void {
    this.saved.waiting = this.saved.waiting.filter((p) => p.agent !== agent);
    this.save();
  }

  async remove(agent: string): Promise<void> {
    if (!this.isApproved(agent)) return;
    const response = await this.request("DELETE", { agent_pubkey: agent });
    if (!response.ok && response.status !== 404)
      throw new Error(`The gateway refused to remove them (${response.status})`);
    this.saved.approved = this.saved.approved.filter((p) => p.agent !== agent);
    this.save();
  }

  private async admit(person: Person): Promise<void> {
    const response = await this.request("POST", {
      agent_pubkey: person.agent,
      capabilities: ["dht_read", "dht_write", "k2"],
    });
    if (!response.ok)
      throw new Error(`The gateway refused to admit them (${response.status}: ${await response.text()})`);
  }

  private request(method: string, body: object): Promise<Response> {
    return fetch(`${this.gateway.url}/admin/agents`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.gateway.adminSecret}` },
      body: JSON.stringify(body),
    });
  }

  private save(): void {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved, null, 2), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}
