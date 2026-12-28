/**
 * Runs the real bridge against a real conductor and a stand-in Telegram server.
 * Needs `hc` and `holochain` on the PATH, and a built telegram-notes.happ.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AdminWebsocket, AppWebsocket, CellType } from "@holochain/client";

const OWNER = 111;
const STRANGER = 222;
const GROUP = -1000;
const happ = resolve("telegram-notes.happ");
const dir = mkdtempSync(join(tmpdir(), "notes-e2e-"));
const wsClientOptions = { origin: "e2e" };
const children = new Set<ChildProcess>();

async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last });
}

async function freePort(): Promise<number> {
  const server = createTcpServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

function start(command: string, args: string[], env: NodeJS.ProcessEnv = {}, stdin?: string): ChildProcess {
  const child = spawn(command, args, {
    cwd: dir,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  for (const stream of [child.stdout!, child.stderr!]) {
    stream.on("data", (data) => process.env.VERBOSE && process.stderr.write(data));
  }
  child.stdin!.end(stdin);
  return child;
}

async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  process.kill(-child.pid!, signal);
  await exited;
}

// --- Stand-in Telegram Bot API ---
type Sent = { chat_id: number; text: string };
const sent: Sent[] = [];
const updates: { update_id: number; message: unknown }[] = [];
let updateId = 0;

const telegram = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const args = body ? JSON.parse(body) : {};
  const method = req.url!.split("/").pop();
  let result: unknown = true;
  if (method === "getMe") result = { id: 1, is_bot: true, first_name: "Notes", username: "notes_bot" };
  if (method === "getUpdates") {
    // As in the real API, asking for an offset forgets every update before it
    while (updates[0] && updates[0].update_id < (args.offset ?? 0)) updates.shift();
    for (let i = 0; i < 10 && updates.length === 0; i++) await sleep(50);
    result = [...updates];
  }
  if (method === "sendMessage") {
    sent.push({ chat_id: Number(args.chat_id), text: args.text });
    result = { message_id: sent.length, date: 0, chat: { id: args.chat_id, type: "group" }, text: args.text };
  }
  res.setHeader("content-type", "application/json").end(JSON.stringify({ ok: true, result }));
});
await new Promise<void>((done) => telegram.listen(0, "127.0.0.1", done));
const telegramApiRoot = `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`;

/** Sends a command as a Telegram user and returns the bot's next message to that chat. */
async function say(from: number, chat: number, text: string): Promise<string> {
  const before = sent.length;
  const length = text.split(" ")[0]!.length;
  updates.push({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: 0,
      from: { id: from, is_bot: false, first_name: "T" },
      chat: { id: chat, type: chat < 0 ? "group" : "private" },
      text,
      entities: [{ type: "bot_command", offset: 0, length }],
    },
  });
  return (await until(`a reply to ${text}`, () => sent.slice(before).find((m) => m.chat_id === chat))).text;
}

const alerts = (text: string) => sent.filter((m) => m.chat_id === GROUP && m.text.startsWith("🔔") && m.text.endsWith(text));

// --- Conductor and bridge ---
const adminPort = await freePort();
const connectAdmin = () => AdminWebsocket.connect({ url: new URL(`ws://127.0.0.1:${adminPort}`), wsClientOptions });
const startConductor = () => start("hc", ["sandbox", "--piped", "-f", String(adminPort), "run", "0"], {}, "test");

const projectRoot = resolve(".");
async function startBridge(): Promise<ChildProcess> {
  const child = start(process.execPath, ["--import", import.meta.resolve("tsx"), join(projectRoot, "bridge/main.ts")], {
    TELEGRAM_BOT_TOKEN: "1:test",
    TELEGRAM_API_ROOT: telegramApiRoot,
    ALLOWED_USER_IDS: String(OWNER),
    NOTIFY_CHAT_ID: String(GROUP),
    HC_ADMIN_PORT: String(adminPort),
    HC_APP_ID: "telegram-notes",
    POLL_SECONDS: "2",
    STATE_FILE: join(dir, "state.json"),
  });
  let output = "";
  child.stdout!.on("data", (data) => (output += data));
  child.stderr!.on("data", (data) => (output += data));
  await until("the bridge to start", () => {
    if (child.exitCode !== null) throw new Error(output);
    return output.includes("Bridge running");
  });
  return child;
}

/** Another person on the same network, writing notes without going through Telegram. */
async function connectPeer(install: boolean): Promise<(text: string) => Promise<unknown>> {
  const installed_app_id = "peer";
  const admin = await connectAdmin();
  if (install) {
    await admin.installApp({ source: { type: "path", value: happ }, installed_app_id, network_seed: "e2e" });
    await admin.enableApp({ installed_app_id });
  }
  const { port } = await admin.attachAppInterface({ allowed_origins: "e2e", installed_app_id });
  const { token } = await admin.issueAppAuthenticationToken({ installed_app_id });
  const app = await AppWebsocket.connect({ url: new URL(`ws://127.0.0.1:${port}`), wsClientOptions, token });
  const cell = (await app.appInfo())!.cell_info["notes"]![0]!;
  assert(cell.type === CellType.Provisioned);
  await admin.authorizeSigningCredentials(cell.value.cell_id);
  return (text) => app.callZome({ role_name: "notes", zome_name: "notes", fn_name: "create_note", payload: text });
}

async function step(name: string, run: () => Promise<void>): Promise<void> {
  await run();
  console.log(`✓ ${name}`);
}

try {
  const generate = start(
    "hc",
    ["sandbox", "--piped", "generate", happ, "--app-id", "telegram-notes", "--network-seed", "e2e", "--in-process-lair", "--root", dir, "--directories", "sandbox"],
    {},
    "test",
  );
  const code = await new Promise((done) => generate.once("exit", done));
  assert.equal(code, 0, "hc sandbox generate failed; rerun with VERBOSE=1");

  let conductor = startConductor();
  await until("the conductor", connectAdmin);
  let peerPost = await until("the peer", () => connectPeer(true));
  await peerPost("written before the bridge existed");
  await sleep(1000);
  let bridge = await startBridge();

  await step("strangers are refused, but can see their ID", async () => {
    assert.match(await say(STRANGER, STRANGER, "/post hello"), /allowlist/);
    assert.match(await say(STRANGER, STRANGER, "/list"), /allowlist/);
    assert.match(await say(STRANGER, STRANGER, "/id"), /User ID: 222/);
  });

  await step("/post saves a note, including Markdown characters", async () => {
    assert.match(await say(OWNER, OWNER, "/post snake_case *and [emoji 🎉"), /Saved to Holochain\.\nuhCkk/);
    assert.match(await say(OWNER, OWNER, "/list"), /snake_case \*and \[emoji 🎉/);
  });

  await step("a note posted in a private chat is announced once in the group", async () => {
    await until("the alert", () => alerts("snake_case *and [emoji 🎉").length);
  });

  await step("a note posted in the group isn't announced there again", async () => {
    assert.match(await say(OWNER, GROUP, "/post from the group"), /Saved/);
    await sleep(5000);
    assert.equal(alerts("from the group").length, 0);
    assert.equal(alerts("snake_case *and [emoji 🎉").length, 1);
  });

  await step("another peer's note is announced", async () => {
    await peerPost("hi from a peer");
    await until("the alert", () => alerts("hi from a peer").length);
  });

  await step("empty and overlong notes are refused, by the bot and by validation", async () => {
    assert.match(await say(OWNER, OWNER, "/post"), /Usage/);
    assert.match(await say(OWNER, OWNER, `/post ${"x".repeat(1001)}`), /too long/);
    await assert.rejects(peerPost("x".repeat(1001)), /longer than 1000/);
    await assert.rejects(peerPost("  "), /cannot be empty/);
  });

  await step("notes written while the bridge was off are announced when it returns", async () => {
    await stop(bridge);
    await peerPost("while you were out");
    bridge = await startBridge();
    await until("the alert", () => alerts("while you were out").length);
  });

  await step("the bridge recovers when the conductor restarts", async () => {
    await stop(conductor);
    await sleep(3000);
    conductor = startConductor();
    await until("the conductor", connectAdmin);
    peerPost = await until("the peer", () => connectPeer(false));
    await peerPost("after the restart");
    await until("the alert", () => alerts("after the restart").length);
    assert.match(await say(OWNER, OWNER, "/post and posting works"), /Saved/);
  });

  await step("nothing was announced twice, and older notes weren't announced", async () => {
    await sleep(5000);
    const all = sent.filter((m) => m.text.startsWith("🔔")).map((m) => m.text);
    assert.equal(new Set(all).size, all.length, all.join("\n"));
    assert.equal(alerts("written before the bridge existed").length, 0);
    assert.match(await say(OWNER, OWNER, "/list"), /written before the bridge existed/);
  });

  console.log("All passed");
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await Promise.all([...children].map((child) => stop(child, "SIGKILL").catch(() => {})));
  rmSync(dir, { recursive: true, force: true });
  process.exit();
}
