/**
 * Passes messages between players' pages while they play. The pages encrypt
 * everything first (see page/live.ts), so this only sees who is talking to whom.
 *
 * A page proves its key by signing a fresh random number. After that, text frames are
 * requests to this server, and binary frames are for other players:
 *   from a page:  [how many recipients] [their 39-byte keys] [message]
 *   to a page:    [the sender's 39-byte key] [message]
 */
import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { decodeHashFromBase64, encodeHashToBase64 } from "@holochain/client";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { Members } from "../../miniapp/server/members.ts";
import { liveChallenge } from "../page/challenge.ts";
import type { Games } from "./games.ts";

const KEY_BYTES = 39;
const MAX_FRAME = 64 * 1024;
/** Frames per second, on average and at most at once. A page moving about sends 10 a second. */
const RATE = 60;
const BURST = 300;
/** Past this, someone's connection is too slow, and dropping updates beats queueing them. */
const MAX_BACKLOG = 512 * 1024;
const GAME_SEED = /^g1\.(uhCAk[\w-]{48})\.[0-9a-f]{32}$/;

/** Ed25519 keys need this in front for Node to accept them. */
const SPKI = Buffer.from("302a300506032b6570032100", "hex");

function signedBy(agent: string, text: string, signature: string): boolean {
  try {
    const raw = decodeHashFromBase64(agent).slice(3, 35);
    const key = createPublicKey({ key: Buffer.concat([SPKI, raw]), format: "der", type: "spki" });
    return verify(null, Buffer.from(text), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export function createLive(options: { members: Members; network: string; games: Games }) {
  const { members, network, games } = options;
  const online = new Map<string, WebSocket>();
  const server = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

  async function prepare(agent: string, seed: string): Promise<string> {
    const host = GAME_SEED.exec(seed)?.[1];
    if (!host) throw new Error("That isn't a game");
    // Only the host can start one. Anyone else may just be early.
    if (host !== agent && !(await games.exists(seed))) throw new Error("That game isn't open yet");
    return games.prepare(seed);
  }

  function relay(agent: string, frame: Buffer): void {
    const count = frame[0] ?? 0;
    const start = 1 + count * KEY_BYTES;
    if (!count || frame.length <= start) return;
    const message = Buffer.concat([decodeHashFromBase64(agent), frame.subarray(start)]);
    for (let i = 0; i < count; i++) {
      const to = encodeHashToBase64(frame.subarray(1 + i * KEY_BYTES, 1 + (i + 1) * KEY_BYTES));
      const socket = online.get(to);
      if (socket && socket.bufferedAmount < MAX_BACKLOG && members.isApproved(to)) socket.send(message);
    }
  }

  server.on("connection", (socket: WebSocket) => {
    const nonce = randomBytes(32).toString("hex");
    let agent: string | undefined;
    let allowance = BURST;
    let last = Date.now();
    const tooSlow = setTimeout(() => agent ?? socket.close(), 15_000);
    const alive = setInterval(() => socket.ping(), 25_000);
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(tooSlow);
      clearInterval(alive);
      if (agent && online.get(agent) === socket) online.delete(agent);
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      const now = Date.now();
      allowance = Math.min(BURST, allowance + ((now - last) * RATE) / 1000);
      last = now;
      if (allowance < 1) return;
      allowance--;

      if (isBinary) {
        if (!agent) return;
        if (!members.isApproved(agent)) return socket.close();
        return relay(agent, data as Buffer);
      }
      let request: { type?: string; agent?: string; signature?: string; id?: number; seed?: string };
      try {
        request = JSON.parse(String(data)) as typeof request;
      } catch {
        return;
      }
      if (request.type === "sign-in" && !agent) {
        const claimed = String(request.agent);
        if (!members.isApproved(claimed)) return socket.close();
        if (!signedBy(claimed, liveChallenge(network, nonce), String(request.signature))) return socket.close();
        agent = claimed;
        online.get(agent)?.close();
        online.set(agent, socket);
        socket.send(JSON.stringify({ type: "ready" }));
      } else if (request.type === "prepare" && agent && members.isApproved(agent)) {
        const { id } = request;
        prepare(agent, String(request.seed)).then(
          (landmark) => socket.send(JSON.stringify({ type: "prepared", id, landmark })),
          (err: Error) => socket.send(JSON.stringify({ type: "prepared", id, error: err.message })),
        );
      }
    });
    socket.send(JSON.stringify({ type: "challenge", nonce }));
  });

  return (req: IncomingMessage, socket: Socket, head: Buffer): void =>
    server.handleUpgrade(req, socket, head, (ws) => server.emit("connection", ws, req));
}
