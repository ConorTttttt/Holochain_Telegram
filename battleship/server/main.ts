import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../../bridge/config.ts";
import { ZomeClient } from "../../bridge/holochain.ts";
import { SeenNotes } from "../../bridge/state.ts";
import { runMiniApp } from "../../miniapp/server/platform.ts";
import { TurnAlerts } from "./alerts.ts";

const folder = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await runMiniApp({
  id: "battleship",
  folder,
  dna: join(folder, "dna/battleship.dna"),
  state: resolve(process.env.BATTLESHIP_STATE ?? join(folder, ".state")),
  port: Number(process.env.BATTLESHIP_PORT ?? 8797),
  botToken: config.battleshipToken,
  url: config.battleshipUrl,
  joining: "Battleship",
  inlineStyles: true,
  createAlerts: ({ api, members, adminPort, state, url }) =>
    new TurnAlerts(
      new ZomeClient(adminPort, "battleship", "battleship", "battleship", ["list_games", "get_game_state"]),
      members,
      new SeenNotes(join(state, "alerted.json")),
      api,
      url,
    ),
});
