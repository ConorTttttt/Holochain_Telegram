import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_AGE_SECONDS = 24 * 60 * 60;

export type TelegramUser = { id: number; name: string };

/** Checks Telegram's signature on the data a Mini App was opened with. Undefined if it isn't genuine or is old. */
export function verifyInitData(initData: string, botToken: string): TelegramUser | undefined {
  const fields = new URLSearchParams(initData);
  const given = Buffer.from(fields.get("hash") ?? "", "hex");
  fields.delete("hash");
  const checked = [...fields]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(checked).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return;

  const age = Date.now() / 1000 - Number(fields.get("auth_date"));
  if (!(age < MAX_AGE_SECONDS)) return;
  const user = JSON.parse(fields.get("user") ?? "null") as {
    id: number;
    first_name: string;
    last_name?: string;
    username?: string;
  } | null;
  if (!user) return;
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ");
  return { id: user.id, name: user.username ? `${name} (@${user.username})` : name };
}
