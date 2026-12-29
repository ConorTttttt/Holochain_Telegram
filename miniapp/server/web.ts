/** The page, the join and approval requests, and a way through to the gateway, all on one address. */
import { existsSync, readFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { extname, join, normalize } from "node:path";
import type { Members, Person } from "./members.ts";
import { verifyInitData } from "./telegram.ts";

type Options = {
  pageFolder: string;
  happ: string;
  network: string;
  botToken: string;
  ownerId: number;
  gatewayPort: number;
  members: Members;
  /** Allows style attributes in the page. Scripts stay restricted either way. */
  inlineStyles: boolean;
  /** Takes over WebSocket connections to /live, for apps that have such a thing. */
  live: ((req: IncomingMessage, socket: Socket, head: Buffer) => void) | undefined;
  onActive(agent: string): void;
  onRequest(person: Person): void;
};

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
};
const PAGE_HEADERS = {
  // Only this page's own code and Telegram's script may run, and data may only go back to this address
  "content-security-policy":
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' https://telegram.org; worker-src 'self'; " +
    "connect-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};
const AGENT_KEY = /^uhCAk[\w-]{48}$/;

// The gateway's own admin address is deliberately not reachable from here
const isGatewayPath = (path: string) => path === "/ws" || path.startsWith("/dht/");

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new Refused(413, "Request too large");
  }
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    throw new Refused(400, "Not valid JSON");
  }
}

export function createWebServer(options: Options): Server {
  const { members } = options;
  const pageHeaders = { ...PAGE_HEADERS };
  if (options.inlineStyles) {
    const policy = "content-security-policy";
    pageHeaders[policy] = pageHeaders[policy].replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");
  }
  const gatewaySockets = new Set<Socket>();

  const describe = (agent: string, isOwner: boolean) => {
    const approved = members.isApproved(agent);
    const show = (p: Person) => ({ agent: p.agent, name: p.name, telegram: p.telegram?.name ?? null });
    return {
      status: approved ? "approved" : members.isWaiting(agent) ? "waiting" : "unknown",
      owner: isOwner,
      members: approved ? members.approved.map((p) => p.agent) : [],
      names: approved ? Object.fromEntries(members.approved.map((p) => [p.agent, p.name])) : {},
      ...(isOwner && { people: { waiting: members.waiting.map(show), approved: members.approved.map(show) } }),
    };
  };

  async function handleApi(path: string, req: IncomingMessage): Promise<unknown> {
    if (path === "/api/network" && req.method === "GET") return { network: options.network };
    if (req.method !== "POST") throw new Refused(405, "Not allowed");

    const body = await readJson(req);
    const agent = String(body.agent);
    if (!AGENT_KEY.test(agent)) throw new Refused(400, "Not a Holochain key");
    const user = verifyInitData(String(body.initData ?? ""), options.botToken);
    const isOwner = user?.id === options.ownerId;

    if (path === "/api/me") {
      if (members.isApproved(agent)) options.onActive(agent);
      return describe(agent, isOwner);
    }
    if (path === "/api/join") {
      const name = String(body.name ?? "").trim();
      if (!name || [...name].length > 40) throw new Refused(400, "A name must have 1 to 40 characters");
      const isNew = !members.isApproved(agent) && !members.isWaiting(agent);
      const person = { agent, name, telegram: user ?? null };
      members.ask(person);
      if (isOwner) await members.approve(agent);
      else if (isNew) options.onRequest(person);
      return describe(agent, isOwner);
    }
    if (path === "/api/decide") {
      if (!isOwner) throw new Refused(403, "Only the owner can do this");
      if (body.action === "approve") await members.approve(agent);
      else if (body.action === "decline") members.decline(agent);
      else if (body.action === "remove") {
        await members.remove(agent);
        // Drop live connections. Everyone still approved reconnects by themselves.
        for (const socket of gatewaySockets) socket.destroy();
      } else throw new Refused(400, "Unknown action");
      return describe(agent, isOwner);
    }
    throw new Refused(404, "Not found");
  }

  const server = createServer(async (req, res) => {
    const path = normalize(new URL(req.url ?? "/", "http://localhost").pathname);
    try {
      if (isGatewayPath(path)) {
        const upstream = request(
          { host: "127.0.0.1", port: options.gatewayPort, path: req.url, method: req.method, headers: req.headers },
          (answer) => {
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(res);
          },
        );
        upstream.on("error", () =>
          res.headersSent ? res.destroy() : res.writeHead(502).end("The gateway isn't answering"),
        );
        req.pipe(upstream);
      } else if (path.startsWith("/api/")) {
        const answer = await handleApi(path, req);
        res
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify(answer));
      } else {
        if (req.method !== "GET") throw new Refused(405, "Not allowed");
        const file = path === "/app.happ" ? options.happ : join(options.pageFolder, path === "/" ? "index.html" : path);
        const type = file === options.happ ? "application/octet-stream" : TYPES[extname(file)];
        if (!type || !existsSync(file)) throw new Refused(404, "Not found");
        res.writeHead(200, { ...pageHeaders, "content-type": type }).end(readFileSync(file));
      }
    } catch (err) {
      if (!(err instanceof Refused)) console.error("Request failed:", err);
      if (!res.headersSent) res.writeHead(err instanceof Refused ? err.status : 500);
      res.end(err instanceof Error ? err.message : "Something went wrong");
    }
  });

  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const path = normalize(new URL(req.url ?? "/", "http://localhost").pathname);
    if (path === "/live" && options.live) return options.live(req, socket, head);
    if (!isGatewayPath(path)) return socket.destroy();
    const upstream = connect(options.gatewayPort, "127.0.0.1", () => {
      const headers = req.rawHeaders.reduce((out, part, i) => out + part + (i % 2 ? "\r\n" : ": "), "");
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    gatewaySockets.add(socket);
    socket.on("close", () => {
      gatewaySockets.delete(socket);
      upstream.destroy();
    });
    upstream.on("close", () => socket.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return server;
}
