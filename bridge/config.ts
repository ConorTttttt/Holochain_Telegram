import "dotenv/config";

function integer(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number`);
  return value;
}

function telegramIds(name: string): number[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const id = Number(part);
      if (!Number.isSafeInteger(id)) throw new Error(`${name} must hold numeric Telegram IDs, not "${part}"`);
      return id;
    });
}

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is missing. Copy .env.example to .env and fill it in.");

export const config = {
  token,
  allowedUserIds: new Set(telegramIds("ALLOWED_USER_IDS")),
  notifyChatId: telegramIds("NOTIFY_CHAT_ID")[0],
  adminPort: integer("HC_ADMIN_PORT", 4444),
  appId: process.env.HC_APP_ID || "telegram-notes",
  pollMs: integer("POLL_SECONDS", 15) * 1000,
  stateFile: process.env.STATE_FILE || "bridge-state.json",
  /** The https:// address your phone opens the Mini App at. */
  miniappUrl: process.env.MINIAPP_URL || undefined,
  battleshipUrl: process.env.BATTLESHIP_URL || undefined,
  /** Battleship can have a bot of its own. Otherwise it shares the main one. */
  battleshipToken: process.env.BATTLESHIP_BOT_TOKEN || token,
  imposterUrl: process.env.IMPOSTER_URL || undefined,
  imposterToken: process.env.IMPOSTER_BOT_TOKEN || token,
  calltestUrl: process.env.CALLTEST_URL || undefined,
  /** Only for a self-hosted Bot API server, or for tests. */
  telegramApiRoot: process.env.TELEGRAM_API_ROOT || undefined,
};
