/** Shared by the Mini App tests: a stand-in Telegram, real browsers, and the real server. */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type BrowserContext, type Page } from "playwright-core";

export const TOKEN = "1:test";
export const port = 8900;
export const url = `http://localhost:${port}/`;
export const dir = mkdtempSync(join(tmpdir(), "miniapp-e2e-"));
const shots = process.env.SCREENSHOTS;

// --- Stand-in Telegram: the Bot API, and the script inside the app ---
export const sent: { chat_id: number; text: string }[] = [];
const botApi = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url?.endsWith("/sendMessage")) sent.push(JSON.parse(body));
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: "private" } } }));
});
await new Promise<void>((done) => botApi.listen(0, "127.0.0.1", done));

export function signedInitData(user: object, token = TOKEN): string {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: "q",
    user: JSON.stringify(user),
  };
  const text = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  return new URLSearchParams({ ...fields, hash: createHmac("sha256", secret).update(text).digest("hex") }).toString();
}

const telegramScript = (initData: string) => `
  const read = (k) => localStorage.getItem("mock-secure:" + k);
  window.Telegram = { WebApp: {
    platform: "mock", initData: ${JSON.stringify(initData)}, isVersionAtLeast: () => true, ready() {}, expand() {},
    SecureStorage: {
      getItem: (k, done) => setTimeout(() => done(null, read(k)), 5),
      setItem: (k, v, done) => { localStorage.setItem("mock-secure:" + k, v); setTimeout(() => done(null, true), 5); },
    },
  } };`;

// --- People ---
export const outgoing: string[] = [];
export const contexts = new Set<BrowserContext>();

type LaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

export async function openAs(profile: string, user?: object, options: LaunchOptions = {}): Promise<Page> {
  const context = await chromium.launchPersistentContext(join(dir, profile), {
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox"],
    viewport: { width: 390, height: 780 },
    deviceScaleFactor: 2,
    ...options,
  });
  contexts.add(context);
  context.on("close", () => contexts.delete(context));
  const page = context.pages()[0] ?? (await context.newPage());
  await context.route("https://telegram.org/**", (route) =>
    route.fulfill({ contentType: "text/javascript", body: user ? telegramScript(signedInitData(user)) : "" }),
  );
  // Everything that leaves the device, to check that no note text is in it
  context.on("request", (request) => {
    outgoing.push(request.url(), request.postDataBuffer()?.toString("latin1") ?? "");
  });
  page.on("websocket", (ws) => ws.on("framesent", ({ payload }) => outgoing.push(payload.toString("latin1" as never))));
  page.on("pageerror", (err) => console.error(`[${profile}]`, err.message));
  page.on(
    "console",
    (m) =>
      (process.env.VERBOSE || /Content Security Policy/.test(m.text())) &&
      console.log(`[${profile}]`, m.text().slice(0, 400)),
  );
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return page;
}

export const press = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).first().click();
export const sees = (page: Page, text: string | RegExp, timeout = 90_000) =>
  page.getByText(text).first().waitFor({ timeout });
export async function join_(page: Page, name: string): Promise<void> {
  await page.getByLabel("Your name").fill(name);
  await press(page, "Join");
}
/** The 24 words, once the page has shown them. */
export async function recoveryPhrase(page: Page): Promise<string> {
  await press(page, "Show the words");
  await page.locator(".phrase li").nth(23).waitFor();
  return (await page.locator(".phrase li").allInnerTexts()).join(" ");
}
export async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${what}`);
}
export const snap = async (page: Page, name: string) =>
  void (shots && (await page.screenshot({ path: join(shots, `${name}.png`) })));
export async function step(name: string, run: () => Promise<void>): Promise<void> {
  await run();
  console.log(`✓ ${name}`);
}

// --- Server ---
let server: ChildProcess;
export async function startServer(entry: string, extra: NodeJS.ProcessEnv): Promise<void> {
  server = spawn(process.execPath, ["--import", "tsx", entry], {
    env: {
      ...process.env,
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_API_ROOT: `http://127.0.0.1:${(botApi.address() as AddressInfo).port}`,
      ALLOWED_USER_IDS: "111",
      ...extra,
    },
  });
  let output = "";
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => ((output += d), process.stderr.write(d)));
  await until(
    "the server",
    () => {
      if (server.exitCode !== null) throw new Error(output);
      return output.includes("Ready at");
    },
    400_000,
  );
}
export async function stopServer(): Promise<void> {
  const exited = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  await exited;
}

export const api = (path: string, body: object) =>
  fetch(`${url}api/${path}`, { method: "POST", body: JSON.stringify(body) });

/** Runs a whole test, then tidies up and exits. */
export async function main(run: () => Promise<void>): Promise<never> {
  try {
    await run();
    console.log("All passed");
  } catch (err) {
    console.error(err);
    let i = 0;
    for (const context of contexts) {
      await context
        .pages()[0]
        ?.screenshot({ path: `/tmp/miniapp-failure-${i++}.png` })
        .catch(() => {});
    }
    process.exitCode = 1;
  }
  await Promise.all([...contexts].map((c) => c.close().catch(() => {})));
  if (server && server.exitCode === null) await stopServer();
  if (!process.env.KEEP) rmSync(dir, { recursive: true, force: true });
  process.exit();
}
