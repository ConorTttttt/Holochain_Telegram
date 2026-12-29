import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../../bridge/config.ts";
import { runMiniApp } from "../../miniapp/server/platform.ts";
import { Games } from "./games.ts";
import { createLive } from "./live.ts";

const folder = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const id = "imposter";

await runMiniApp({
  id,
  folder,
  dna: join(folder, "dna/game.dna"),
  state: resolve(process.env.IMPOSTER_STATE ?? join(folder, ".state")),
  port: Number(process.env.IMPOSTER_PORT ?? 8807),
  botToken: config.imposterToken,
  url: config.imposterUrl,
  joining: "Imposter",
  inlineStyles: true,
  quickNetworks: true,
  createLive: ({ members, network, adminPorts }) => createLive({ members, network, games: new Games(id, adminPorts) }),
});
