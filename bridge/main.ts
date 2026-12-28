import { encodeHashToBase64 } from "@holochain/client";
import { Bot, type Context } from "grammy";
import { config } from "./config.ts";
import { Notes, type NoteView } from "./holochain.ts";
import { SeenNotes } from "./state.ts";

const MAX_NOTE_CHARS = 1000; // Same limit as the integrity zome
const LIST_SIZE = 10;
const LIST_PREVIEW_CHARS = 300; // Keeps /list under Telegram's 4096-character limit

const seen = new SeenNotes(config.stateFile);
const notes = new Notes(config.adminPort, config.appId, () => void sync());
const bot = new Bot(config.token, { client: { apiRoot: config.telegramApiRoot } });

/** Runs jobs one at a time, so a sync can't announce a note that /post is still confirming. */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job);
  queue = result.catch(() => {});
  return result;
}

const shortAuthor = (note: NoteView) => encodeHashToBase64(note.author).slice(-8);

function preview(text: string): string {
  const chars = [...text];
  return chars.length > LIST_PREVIEW_CHARS ? `${chars.slice(0, LIST_PREVIEW_CHARS).join("")}…` : text;
}

// Messages are sent as plain text: with parse_mode, a note containing "_" or "*" makes Telegram reject the message.

async function announceNew(chatId: number): Promise<void> {
  for (const { action_hash, timestamp } of await notes.list()) {
    const hash = encodeHashToBase64(action_hash);
    if (timestamp < seen.sinceMicros || seen.has(hash)) continue;
    const note = await notes.get(action_hash);
    if (!note) continue; // Still arriving from the network; the next sync tries again
    await bot.api.sendMessage(chatId, `🔔 New note from …${shortAuthor(note)}:\n${note.text}`);
    seen.add(hash);
  }
}

let stopping = false;
let syncWaiting = false;
async function sync(): Promise<void> {
  const chatId = config.notifyChatId;
  if (chatId === undefined || syncWaiting || stopping) return;
  syncWaiting = true;
  try {
    await exclusive(() => {
      syncWaiting = false;
      return announceNew(chatId);
    });
  } catch (err) {
    console.error("Sync failed, will retry:", err instanceof Error ? err.message : err);
  }
}

async function requireAllowed(ctx: Context, next: () => Promise<void>): Promise<void> {
  if (ctx.from && config.allowedUserIds.has(ctx.from.id)) return next();
  await ctx.reply("You're not on this bot's allowlist. Send /id and give the user ID to its owner.");
}

bot.command(["start", "help"], (ctx) =>
  ctx.reply("/post <text> saves a note to Holochain\n/list shows recent notes\n/id shows your Telegram IDs"),
);

bot.command("id", (ctx) => ctx.reply(`User ID: ${ctx.from?.id ?? "unknown"}\nChat ID: ${ctx.chat.id}`));

bot.command("post", requireAllowed, async (ctx) => {
  const text = ctx.match.trim();
  if (!text) return void (await ctx.reply("Usage: /post <your note>"));
  if ([...text].length > MAX_NOTE_CHARS) {
    return void (await ctx.reply(`That note is too long. The limit is ${MAX_NOTE_CHARS} characters.`));
  }
  const hash = await exclusive(async () => {
    const created = encodeHashToBase64(await notes.create(text));
    if (ctx.chat.id === config.notifyChatId) seen.add(created); // The reply below is announcement enough
    return created;
  });
  await ctx.reply(`Saved to Holochain.\n${hash}`);
});

bot.command("list", requireAllowed, async (ctx) => {
  const recent = (await notes.list()).slice(-LIST_SIZE);
  if (recent.length === 0) return void (await ctx.reply("No notes yet."));
  const lines = await Promise.all(
    recent.map(async ({ action_hash }) => {
      const note = await notes.get(action_hash);
      return note ? `• ${preview(note.text)} (…${shortAuthor(note)})` : "• (still arriving from the network)";
    }),
  );
  await ctx.reply(`Latest notes:\n${lines.join("\n")}`);
});

bot.catch(async ({ error, ctx }) => {
  console.error("Command failed:", error);
  await ctx.reply("Something went wrong talking to Holochain. Check /list before trying again.").catch(() => {});
});

if (config.allowedUserIds.size === 0) console.warn("ALLOWED_USER_IDS is empty, so nobody can use /post or /list.");
if (config.notifyChatId === undefined) console.warn("NOTIFY_CHAT_ID is empty, so new notes won't be announced.");

await notes.list(); // Fail now, with a clear error, if Holochain isn't reachable
void sync();
const timer = setInterval(() => void sync(), config.pollMs);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await bot.stop();
    await queue;
    process.exit(0);
  });
}

await bot.start({ onStart: (me) => console.log(`Bridge running as @${me.username}`) });
