/** Gives people a way to open the game from Telegram. Run it again if the address changes. */
import { Api, InlineKeyboard } from "grammy";
import { config } from "../../bridge/config.ts";

const url = config.battleshipUrl;
if (!url?.startsWith("https://")) throw new Error("Put the game's https:// address in BATTLESHIP_URL in .env");
const api = new Api(config.battleshipToken, { apiRoot: config.telegramApiRoot });

if (config.battleshipToken === config.token) {
  // A bot has only one menu button, and on this bot it opens the notes app
  const [owner] = config.allowedUserIds;
  if (owner === undefined) throw new Error("Put your Telegram user ID first in ALLOWED_USER_IDS in .env");
  const message = await api.sendMessage(owner, "Battleship", {
    reply_markup: new InlineKeyboard().webApp("Play", url),
  });
  await api.pinChatMessage(owner, message.message_id, { disable_notification: true }).catch(() => {});
  console.log("Sent you a Play button in your private chat with the bot, and pinned it.");
} else {
  await api.setChatMenuButton({ menu_button: { type: "web_app", text: "Play", web_app: { url } } });
  console.log("Done. Anyone who opens your Battleship bot can press Play beside the message box.");
}
