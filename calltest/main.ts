/** Serves the call test page, introduces two devices to each other, and collects results. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Api, InlineKeyboard } from "grammy";
import { WebSocketServer, type WebSocket } from "ws";
import { config } from "../bridge/config.ts";

const folder = dirname(fileURLToPath(import.meta.url));
const resultsFile = process.env.CALLTEST_RESULTS ?? join(folder, "results.txt");
const port = Number(process.env.CALLTEST_PORT ?? 8817);
/** In the page's address, so that knowing the computer's name isn't enough. It stays the same between runs. */
const key = createHmac("sha256", config.token).update("call test page").digest("hex").slice(0, 24);
const MAX_REPORT = 20_000;

const PAGE: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/test.js": ["test.js", "text/javascript; charset=utf-8"],
};

function allowed(url: URL): boolean {
  const given = Buffer.from(url.searchParams.get("key") ?? "");
  return given.length === key.length && timingSafeEqual(given, Buffer.from(key));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "POST" && url.pathname === "/report") {
    if (!allowed(url)) return res.writeHead(403).end();
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > MAX_REPORT) return res.writeHead(413).end();
    }
    // Control characters could otherwise play tricks with the terminal
    const report = `\n--- ${new Date().toLocaleString()} ---\n${text.replace(/[^\P{C}\n]/gu, "")}\n`;
    console.log(report);
    appendFileSync(resultsFile, report);
    return res.writeHead(204).end();
  }
  const page = PAGE[url.pathname];
  if (req.method !== "GET" || !page) return res.writeHead(404).end();
  res.writeHead(200, {
    "content-type": page[1],
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(self), microphone=(self)",
  });
  res.end(readFileSync(join(folder, "page", page[0])));
});

const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const inCall = new Set<WebSocket>();

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!allowed(url) || !["/signal", "/echo"].includes(url.pathname)) return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.on("error", () => {});
    if (url.pathname === "/echo") ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
    else joinCall(ws);
  });
});

/** One call at a time, between two devices. What they say to each other here is only how to connect. */
function joinCall(ws: WebSocket): void {
  if (inCall.size >= 2) {
    ws.send(JSON.stringify({ type: "full" }));
    return ws.close();
  }
  inCall.add(ws);
  const other = () => [...inCall].find((s) => s !== ws);
  const alive = setInterval(() => ws.ping(), 20_000);
  ws.on("message", (data) => other()?.send(String(data)));
  ws.on("close", () => {
    clearInterval(alive);
    inCall.delete(ws);
    for (const s of inCall) s.send(JSON.stringify({ type: "left" }));
  });
  const waiting = other();
  if (waiting) {
    waiting.send(JSON.stringify({ type: "start", offer: false }));
    ws.send(JSON.stringify({ type: "start", offer: true }));
  }
}

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use. Is the test already running?` : err.message);
  process.exit(1);
});

server.listen(port, "127.0.0.1", async () => {
  if (!config.calltestUrl?.startsWith("https://")) {
    console.log("Put the page's https:// address in CALLTEST_URL in .env, then start this again.");
    console.log("Phones only allow the camera on an https:// address.");
    process.exit(1);
  }
  const address = new URL(config.calltestUrl);
  address.searchParams.set("key", key);
  console.log(`Ready at the address below. Use it to open the page on a second device.\n\n  ${address}\n`);
  const [owner] = config.allowedUserIds;
  try {
    if (owner === undefined) throw new Error("ALLOWED_USER_IDS is empty in .env");
    await new Api(config.token, { apiRoot: config.telegramApiRoot }).sendMessage(owner, "Call test", {
      reply_markup: new InlineKeyboard().webApp("Open the test", address.href),
    });
    console.log("Your bot has sent you a button that opens it in Telegram. Results will appear here.");
  } catch (err) {
    console.log(`Couldn't send you the button: ${err instanceof Error ? err.message : err}`);
  }
});
