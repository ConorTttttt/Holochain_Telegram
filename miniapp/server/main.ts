import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../../bridge/config.ts";
import { ZomeClient } from "../../bridge/holochain.ts";
import { SeenNotes } from "../../bridge/state.ts";
import { NoteAlerts } from "./alerts.ts";
import { runMiniApp } from "./platform.ts";

const folder = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await runMiniApp({
  id: "private-notes",
  folder,
  dna: resolve(folder, "../dnas/private-notes/private-notes.dna"),
  state: resolve(process.env.MINIAPP_STATE ?? join(folder, ".state")),
  port: Number(process.env.MINIAPP_PORT ?? 8787),
  botToken: config.token,
  url: config.miniappUrl,
  joining: "your private notes",
  createAlerts: ({ api, members, adminPort, state, url }) =>
    new NoteAlerts(
      new ZomeClient(adminPort, "private-notes", "private_notes", "private_notes", ["list_inbox"]),
      members,
      new SeenNotes(join(state, "alerted.json")),
      api,
      url,
    ),
});
