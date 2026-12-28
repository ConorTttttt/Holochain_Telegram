/** Contacts and conversations, kept in memory only once opened. */
import { decodeHashFromBase64, encodeHashToBase64 } from "@holochain/client";
import type { Conductor, Keys } from "./conductor";
import { open, seal, sealId } from "./sealing";

type Ref = { action_hash: ArrayLike<number>; timestamp: number };
type MessageView = { from: ArrayLike<number>; to: ArrayLike<number>; sealed: ArrayLike<number>; timestamp: number };
export type Note = { id: string; mine: boolean; text: string | null; at: Date };

const bytes = (value: ArrayLike<number>) => Uint8Array.from(value);
const b64 = (value: ArrayLike<number>) => encodeHashToBase64(bytes(value));

export class Notebook {
  /** Agent key -> name */
  readonly names = new Map<string, string>();
  /** Agent key of the other person -> notes, oldest first */
  readonly conversations = new Map<string, Note[]>();
  private readonly loadedProfiles = new Set<string>();
  private readonly loadedNotes = new Set<string>();
  private readonly seals = new Set<string>();

  constructor(
    private readonly conductor: Conductor,
    private readonly keys: Keys,
  ) {}

  get me(): string {
    return this.conductor.agent;
  }

  async setName(name: string): Promise<void> {
    await this.conductor.call("set_profile", name);
    this.names.set(this.me, name);
  }

  async send(to: string, text: string): Promise<void> {
    const sealed = await seal(this.keys.lair, { network: this.conductor.dna, from: this.me, to, text });
    await this.conductor.call("send_message", { to: decodeHashFromBase64(to), sealed });
  }

  /** Loads whatever is new. Returns true if anything changed. */
  async refresh(): Promise<boolean> {
    const profiles = await this.loadProfiles();
    const me = decodeHashFromBase64(this.me);
    const inbox = await this.loadNotes(await this.conductor.call<Ref[]>("list_inbox", me));
    const sent = await this.loadNotes(await this.conductor.call<Ref[]>("list_sent", me));
    return profiles || inbox || sent;
  }

  private async loadProfiles(): Promise<boolean> {
    let changed = false;
    // Oldest first, so a person's newest name wins
    for (const ref of await this.conductor.call<Ref[]>("list_profiles", null)) {
      const hash = b64(ref.action_hash);
      if (this.loadedProfiles.has(hash)) continue;
      const profile = await this.conductor.call<{ agent: ArrayLike<number>; name: string } | null>(
        "get_profile",
        bytes(ref.action_hash),
      );
      if (!profile) continue; // Still arriving
      this.loadedProfiles.add(hash);
      this.names.set(b64(profile.agent), profile.name);
      changed = true;
    }
    return changed;
  }

  private async loadNotes(refs: Ref[]): Promise<boolean> {
    let changed = false;
    for (const ref of refs) {
      const hash = b64(ref.action_hash);
      if (this.loadedNotes.has(hash)) continue;
      const message = await this.conductor.call<MessageView | null>("get_message", bytes(ref.action_hash));
      if (!message) continue; // Still arriving
      this.loadedNotes.add(hash);

      const [from, to, sealed] = [b64(message.from), b64(message.to), bytes(message.sealed)];
      if (from !== this.me && to !== this.me) continue;
      let text: string | null = null;
      try {
        text = await open(this.keys.lair, this.me, { network: this.conductor.dna, from, to }, sealed);
        const id = sealId(sealed);
        if (this.seals.has(id)) continue; // A copy of a note we already have
        this.seals.add(id);
      } catch (err) {
        console.warn("Could not open a note:", err);
      }
      const other = from === this.me ? to : from;
      const notes = this.conversations.get(other) ?? [];
      notes.push({ id: hash, mine: from === this.me, text, at: new Date(message.timestamp / 1000) });
      notes.sort((a, b) => a.at.getTime() - b.at.getTime());
      this.conversations.set(other, notes);
      changed = true;
    }
    return changed;
  }
}
