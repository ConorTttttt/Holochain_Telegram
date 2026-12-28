import { decodeHashFromBase64, encodeHashToBase64, type ActionHash } from "@holochain/client";
import { InlineKeyboard, type Api } from "grammy";
import type { ZomeClient } from "../../bridge/holochain.ts";
import type { SeenNotes } from "../../bridge/state.ts";
import type { Alerts } from "./platform.ts";
import type { Members } from "./members.ts";

type Ref = { action_hash: ActionHash; timestamp: number };

/** Someone who used the app this recently will see the note there. */
const ACTIVE_MS = 20_000;

/** Tells people on Telegram that a note arrived. It can't say more, because it can't read them. */
export class NoteAlerts implements Alerts {
  private readonly lastActive = new Map<string, number>();
  private running = false;

  constructor(
    private readonly conductor: ZomeClient<"list_inbox">,
    private readonly members: Members,
    private readonly seen: SeenNotes,
    private readonly api: Api,
    private readonly appUrl: string,
  ) {}

  active(agent: string): void {
    this.lastActive.set(agent, Date.now());
  }

  async check(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const person of this.members.approved) {
        if (person.telegram) await this.checkPerson(person.agent, person.telegram.id);
      }
    } catch (err) {
      console.error("Alert check failed, will retry:", err instanceof Error ? err.message : err);
    } finally {
      this.running = false;
    }
  }

  private async checkPerson(agent: string, chatId: number): Promise<void> {
    const inbox = await this.conductor.call<Ref[]>("list_inbox", decodeHashFromBase64(agent));
    const fresh = inbox
      .filter((ref) => ref.timestamp >= this.seen.sinceMicros)
      .map((ref) => encodeHashToBase64(ref.action_hash))
      .filter((hash) => !this.seen.has(hash));
    if (fresh.length === 0) return;

    if (Date.now() - (this.lastActive.get(agent) ?? 0) > ACTIVE_MS) {
      const text = fresh.length === 1 ? "You have a new private note." : `You have ${fresh.length} new private notes.`;
      try {
        await this.api.sendMessage(chatId, text, { reply_markup: new InlineKeyboard().webApp("Open", this.appUrl) });
      } catch (err) {
        // One person blocking the bot mustn't stop everyone else's alerts
        console.error("Could not alert someone:", err instanceof Error ? err.message : err);
      }
    }
    for (const hash of fresh) this.seen.add(hash);
  }
}
