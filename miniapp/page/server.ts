/** Talks to the small server that hosts this page. It never sees keys or note contents. */
import { telegram } from "./telegram";

export type Member = { agent: string; name: string; telegram: string | null };
export type Me = {
  status: "unknown" | "waiting" | "approved";
  owner: boolean;
  /** Agent keys that may use the gateway. Empty until approved. */
  members: string[];
  /** What each member called themselves when joining */
  names: Record<string, string>;
  /** Only for the owner */
  people?: { waiting: Member[]; approved: Member[] };
};

async function post<T>(path: string, body: object): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, initData: telegram?.initData ?? "" }),
  });
  if (!response.ok) throw new Error((await response.text()) || "The server didn't answer");
  return (await response.json()) as T;
}

export const getNetwork = async () => {
  const response = await fetch("api/network");
  if (!response.ok) throw new Error("The server isn't ready. Try again in a minute.");
  return ((await response.json()) as { network: string }).network;
};
export const askToJoin = (agent: string, name: string) => post<Me>("api/join", { agent, name });
export const checkIn = (agent: string) => post<Me>("api/me", { agent });
export const decide = (agent: string, action: "approve" | "decline" | "remove") =>
  post<Me>("api/decide", { agent, action });
