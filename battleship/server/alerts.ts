import { decodeHashFromBase64, encodeHashToBase64, type ActionHash, type AgentPubKey } from "@holochain/client";
import { InlineKeyboard, type Api } from "grammy";
import type { ZomeClient } from "../../bridge/holochain.ts";
import type { SeenNotes } from "../../bridge/state.ts";
import type { Members, Person } from "../../miniapp/server/members.ts";
import type { Alerts } from "../../miniapp/server/platform.ts";

type Shot = { turn: number; coordinate: string; hit: boolean | null };
export type GameState = {
  host: AgentPubKey;
  guest: AgentPubKey;
  status: "waitingForBoards" | "inProgress" | "reveal" | "complete";
  hostCommitted: boolean;
  guestCommitted: boolean;
  hostShots: Shot[];
  guestShots: Shot[];
  winner: AgentPubKey | null;
  hostRevealed: boolean;
  guestRevealed: boolean;
};

/** Someone who used the app this recently will see what happened there. */
const ACTIVE_MS = 20_000;

/** What a game is waiting for one player to do, if anything. `id` is different for every new event. */
export function nudge(state: GameState, isHost: boolean, opponent: string): { id: string; text: string } | undefined {
  const [mine, theirs] = isHost ? [state.hostShots, state.guestShots] : [state.guestShots, state.hostShots];
  const [committed, opponentReady] = isHost
    ? [state.hostCommitted, state.guestCommitted]
    : [state.guestCommitted, state.hostCommitted];

  if (state.status === "waitingForBoards") {
    if (committed) return;
    if (!isHost) return { id: "invite", text: `${opponent} challenged you to Battleship. Place your ships to start.` };
    return opponentReady ? { id: "ready", text: `${opponent} is ready. Place your ships to start.` } : undefined;
  }
  if (state.status === "inProgress") {
    const incoming = theirs.find((shot) => shot.hit === null);
    if (incoming) {
      return {
        id: `shot:${incoming.turn}`,
        text: `${opponent} fired at ${incoming.coordinate}. Open the game to see if it hit, then take your shot.`,
      };
    }
    // The host goes first, and nobody has just fired at them to say so
    if (isHost && mine.length === 0) return { id: "start", text: `${opponent} is ready. You fire first.` };
    return;
  }
  const won = encodeHashToBase64(state.winner!) === encodeHashToBase64(isHost ? state.host : state.guest);
  const revealed = isHost ? state.hostRevealed : state.guestRevealed;
  if (revealed) return;
  return {
    id: "over",
    text: `${won ? "You beat" : "You lost to"} ${opponent}. Open the game to reveal your board and check it was fair.`,
  };
}

export class TurnAlerts implements Alerts {
  private readonly lastActive = new Map<string, number>();
  private readonly finished = new Set<string>();
  private running = false;

  constructor(
    private readonly conductor: ZomeClient<"list_games" | "get_game_state">,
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
      const people = new Map(this.members.approved.map((person) => [person.agent, person]));
      const games = new Map<string, ActionHash>();
      for (const agent of people.keys()) {
        for (const hash of await this.conductor.call<ActionHash[]>("list_games", decodeHashFromBase64(agent))) {
          games.set(encodeHashToBase64(hash), hash);
        }
      }
      for (const [id, hash] of games) {
        if (this.finished.has(id)) continue;
        try {
          await this.checkGame(id, await this.conductor.call<GameState>("get_game_state", hash), people);
        } catch (err) {
          // Usually part of the game is still arriving from the network
          if (process.env.VERBOSE) console.error("Could not check a game:", err);
        }
      }
    } catch (err) {
      console.error("Alert check failed, will retry:", err instanceof Error ? err.message : err);
    } finally {
      this.running = false;
    }
  }

  private async checkGame(id: string, state: GameState, people: Map<string, Person>): Promise<void> {
    if (state.status === "complete") this.finished.add(id);
    const [host, guest] = [encodeHashToBase64(state.host), encodeHashToBase64(state.guest)];
    for (const isHost of [true, false]) {
      const player = people.get(isHost ? host : guest);
      if (!player?.telegram) continue;
      const found = nudge(state, isHost, people.get(isHost ? guest : host)?.name ?? "Your opponent");
      const key = found && `${id}:${player.agent}:${found.id}`;
      if (!key || this.seen.has(key)) continue;
      if (Date.now() - (this.lastActive.get(player.agent) ?? 0) > ACTIVE_MS) {
        try {
          const reply_markup = new InlineKeyboard().webApp("Play", this.appUrl);
          await this.api.sendMessage(player.telegram.id, found.text, { reply_markup });
        } catch (err) {
          // One person blocking the bot mustn't stop everyone else's alerts
          console.error("Could not alert someone:", err instanceof Error ? err.message : err);
        }
      }
      this.seen.add(key);
    }
  }
}
