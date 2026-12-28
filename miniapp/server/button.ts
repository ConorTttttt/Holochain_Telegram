/** Puts an "Open" button for the Mini App in your bot's chat menu. Run it again if the address changes. */
import { Api } from "grammy";
import { config } from "../../bridge/config.ts";

if (!config.miniappUrl?.startsWith("https://"))
  throw new Error("Put the Mini App's https:// address in MINIAPP_URL in .env");
const api = new Api(config.token, { apiRoot: config.telegramApiRoot });
await api.setChatMenuButton({ menu_button: { type: "web_app", text: "Notes", web_app: { url: config.miniappUrl } } });
console.log("Done. Open your private chat with the bot and press the Notes button beside the message box.");
