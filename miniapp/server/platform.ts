/**
 * Hosts a Mini App on one local port, with the gateway and conductors behind it.
 * Needs `hc`, `holochain` and `kitsune2-bootstrap-srv` on the PATH (the dev shell has them).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AdminWebsocket } from "@holochain/client";
import { Api, InlineKeyboard } from "grammy";
import { config } from "../../bridge/config.ts";
import { Members } from "./members.ts";
import { Services, requireFreePorts } from "./services.ts";
import { createWebServer } from "./web.ts";

const ALERT_CHECK_MS = 5000;

export type Alerts = {
  /** Someone has the app open, so they'll see what's new there. */
  active(agent: string): void;
  check(): Promise<void>;
};

export type MiniApp = {
  /** Also names the network and the installed app, so changing it starts over. */
  id: string;
  /** Holds happ.yaml and dist, and .state unless told otherwise. */
  folder: string;
  dna: string;
  state: string;
  /** The next four ports are used too. */
  port: number;
  botToken: string;
  /** The https:// address phones open it at. Without it there are no alerts. */
  url: string | undefined;
  /** Finishes "… is asking to join" */
  joining: string;
  /** Lets the page's own HTML use style attributes. */
  inlineStyles?: boolean;
  /** For an app that opens new networks while people wait. Has the conductors find each other sooner. */
  quickNetworks?: boolean;
  /** Handles WebSocket connections to /live. */
  createLive?(context: {
    members: Members;
    network: string;
    adminPorts: number[];
  }): (req: IncomingMessage, socket: Socket, head: Buffer) => void;
  /** Leave out for an app that sends no alerts. */
  createAlerts?(context: { api: Api; members: Members; adminPort: number; state: string; url: string }): Alerts;
};

/** Holochain's own timings suit strangers across the internet. These two conductors only have each other. */
function hurry(sandbox: string): void {
  const file = join(sandbox, "conductor-config.yaml");
  const config = readFileSync(file, "utf8");
  if (config.includes("coreBootstrap:")) return;
  if (!config.includes("\n  advanced:\n")) throw new Error(`${file} isn't laid out as expected`);
  const timings = [
    "  advanced:",
    "    coreBootstrap:",
    "      backoffMinMs: 500",
    "      backoffMaxMs: 2000",
    "    k2Gossip:",
    "      initialInitiateIntervalMs: 500",
    "      initiateIntervalMs: 10000",
    "      initiateJitterMs: 1000",
    "      minInitiateIntervalMs: 5000",
    // The first try often gets no answer, because the other one hasn't heard of it yet
    "      roundTimeoutMs: 1500",
  ].join("\n");
  writeFileSync(file, config.replace("\n  advanced:\n", `\n${timings}\n`));
}

export async function runMiniApp(app: MiniApp): Promise<void> {
  const { folder, state, port, dna } = app;
  const ports = { bootstrap: port + 1, gateway: port + 2, admin: port + 3, secondAdmin: port + 4 };
  const bootstrap = `http://127.0.0.1:${ports.bootstrap}`;
  const gatewayUrl = `http://127.0.0.1:${ports.gateway}`;
  const gateway = process.env.LINKER_BIN ?? resolve(dirname(fileURLToPath(import.meta.url)), "../bin/h2hc-linker");
  const happ = join(state, `${app.id}.happ`);
  const sandbox = join(state, "sandbox");

  if (!existsSync(gateway)) throw new Error("The gateway isn't built yet. Run: npm run miniapp:gateway");
  if (!existsSync(dna)) throw new Error("Run this first: npm run build:happ");
  const [ownerId] = config.allowedUserIds;
  if (ownerId === undefined) throw new Error("Put your Telegram user ID first in ALLOWED_USER_IDS in .env");
  mkdirSync(state, { recursive: true, mode: 0o700 });

  /** Creates a secret the first time, then keeps using it. */
  function savedSecret(name: string): string {
    const file = join(state, name);
    if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString("hex"), { mode: 0o600 });
    return readFileSync(file, "utf8");
  }

  /** The page works out the network from the app file, so the seed has to be inside it. */
  async function packApp(network: string): Promise<void> {
    const build = join(state, "app");
    mkdirSync(build, { recursive: true });
    const manifest = readFileSync(join(folder, "happ.yaml"), "utf8")
      .replace("network_seed: null", `network_seed: ${JSON.stringify(network)}`)
      .replace(/path: .*\.dna/, `path: ${JSON.stringify(dna)}`);
    writeFileSync(join(build, "happ.yaml"), manifest);
    await services.runOnce({ name: "pack", command: "hc", args: ["app", "pack", build, "-o", happ] });
  }

  /**
   * The gateway only sends notes to conductors that have declared they store the whole network's data.
   * They declare it after syncing with each other, which is why there are two.
   */
  async function storageReady(): Promise<void> {
    const admin = await AdminWebsocket.connect({
      url: new URL(`ws://127.0.0.1:${ports.admin}`),
      wsClientOptions: { origin: "miniapp" },
    });
    try {
      const infos = await admin.agentInfo({ dna_hashes: null });
      const full = infos.filter((info) => {
        const { storageArc } = JSON.parse(JSON.parse(info).agentInfo) as { storageArc: [number, number] | null };
        return storageArc?.[0] === 0 && storageArc[1] === 2 ** 32 - 1;
      });
      if (full.length < 2) throw new Error(`${full.length} of 2 conductors ready`);
    } finally {
      await admin.client.close();
    }
  }

  const services = new Services(state);
  try {
    await requireFreePorts([port, ...Object.values(ports)]);
    const network = `${app.id}-${savedSecret("network")}`;
    const adminSecret = savedSecret("gateway-admin");
    const passphrase = savedSecret("conductor-passphrase");

    services.keepRunning({
      name: "bootstrap",
      command: "kitsune2-bootstrap-srv",
      args: ["--listen", `127.0.0.1:${ports.bootstrap}`],
    });
    await services.until("The bootstrap server", async () => {
      if (!(await fetch(`${bootstrap}/health`)).ok) throw new Error("not ready");
    });
    if (!existsSync(happ)) await packApp(network);
    if (!existsSync(sandbox)) {
      console.log("Creating two conductors…");
      await services.runOnce({
        name: "create-conductors",
        command: "hc",
        args: [
          "sandbox",
          "--piped",
          "generate",
          happ,
          "--app-id",
          app.id,
          "--in-process-lair",
          "--num-sandboxes",
          "2",
          "--root",
          state,
          "--directories",
          "sandbox,sandbox-2",
          "network",
          "--bootstrap",
          bootstrap,
          "quic",
          bootstrap,
        ],
        stdin: passphrase,
      });
    }
    if (app.quickNetworks) for (const name of ["sandbox", "sandbox-2"]) hurry(join(state, name));
    services.keepRunning({
      name: "conductors",
      command: "hc",
      args: ["sandbox", "--piped", "-f", `${ports.admin},${ports.secondAdmin}`, "run", "--all"],
      stdin: passphrase,
    });
    services.keepRunning({
      name: "gateway",
      command: gateway,
      args: [],
      env: {
        H2HC_LINKER_ADDRESS: "127.0.0.1",
        H2HC_LINKER_PORT: String(ports.gateway),
        H2HC_LINKER_BOOTSTRAP_URL: bootstrap,
        H2HC_LINKER_RELAY_URL: bootstrap,
        H2HC_LINKER_ADMIN_SECRET: adminSecret,
        // Off, so people are only ever given notes a real conductor has checked
        H2HC_LINKER_LOCAL_AUTHORITY_FALLBACK: "false",
        RUST_LOG: process.env.RUST_LOG ?? "warn",
      },
    });
    await services.until("The gateway", () => fetch(`${gatewayUrl}/health`));
    console.log("Waiting for the conductors to share the storage. This can take a minute or two…");
    await services.until("Storage", storageReady, 300);

    const members = new Members(join(state, "members.json"), { url: gatewayUrl, adminSecret });
    await members.admitAll();

    const api = new Api(app.botToken, { apiRoot: config.telegramApiRoot });
    const openButton = app.url && new InlineKeyboard().webApp("Open", app.url);
    let alerts: Alerts | undefined;
    if (app.url && app.createAlerts) {
      alerts = app.createAlerts({ api, members, adminPort: ports.admin, state, url: app.url });
      setInterval(() => void alerts?.check(), ALERT_CHECK_MS);
    } else if (!app.url) {
      console.warn("There's no public address in .env, so nobody gets alerts on Telegram.");
    }

    const server = createWebServer({
      pageFolder: join(folder, "dist"),
      happ,
      network,
      botToken: app.botToken,
      inlineStyles: app.inlineStyles ?? false,
      ownerId,
      gatewayPort: ports.gateway,
      members,
      live: app.createLive?.({ members, network, adminPorts: [ports.admin, ports.secondAdmin] }),
      onActive: (agent) => alerts?.active(agent),
      onRequest: (person) => {
        const who = person.telegram
          ? `${person.telegram.name} on Telegram`
          : "someone in a browser, not confirmed by Telegram";
        api
          .sendMessage(
            ownerId,
            `“${person.name}” is asking to join ${app.joining}. This is ${who}.`,
            openButton ? { reply_markup: openButton } : {},
          )
          .catch((err: Error) => console.error("Could not tell the owner about a request:", err.message));
      },
    });
    server.listen(port, "127.0.0.1", () => console.log(`Ready at http://localhost:${port}. Press Ctrl+C to stop.`));
  } catch (err) {
    services.stop(err instanceof Error ? err.message : String(err));
  }
}
