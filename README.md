# Holochain Telegram bot

Four things live here: a **bot** for shared notes (below), and three Mini Apps: [private notes](#private-notes-mini-app), [Battleship](#battleship-mini-app) and [Imposter](#imposter-mini-app). They use separate networks and can run together.

Shared notes stored on Holochain, which you can read and write from Telegram.

```
Telegram <-> bridge (Node, grammY) <-> your Holochain conductor <-> other peers
```

Built for Holochain 0.7.3 (HDK 0.7.3, HDI 0.8.3, `@holochain/client` 0.21.3).

## Set up

1. In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token.
2. Enter the dev shell and build. The shell needs [Nix](https://developer.holochain.org/get-started/); the first run takes a while.

   ```bash
   nix develop
   npm install
   npm run build:happ
   ```

3. Create a conductor with the app installed. Choose your own seed: only people using the same seed share your notes.

   ```bash
   npm run sandbox:new -- "choose-a-long-random-seed"
   npm run sandbox:run        # leave this running
   ```

4. In a second terminal, in the dev shell, configure and start the bridge:

   ```bash
   cp .env.example .env       # paste in your token
   npm run bridge
   ```

5. Send your bot `/id`. Put the user ID in `ALLOWED_USER_IDS` and the chat ID in `NOTIFY_CHAT_ID`, then restart the bridge.
6. Send `/post Hello from Telegram`.

For alerts in a group, add the bot to it and send `/id` there to get that chat's ID.

## Commands

| Command | Does | Who |
| --- | --- | --- |
| `/post <text>` | Saves a note | Allowlist |
| `/list` | Shows the last 10 notes | Allowlist |
| `/id` | Shows your user and chat IDs | Anyone |

## Things to know

- **One identity.** Every note posted through Telegram is signed by the bridge's Holochain key, not by the person who sent it.
- **Notes are lasting and shared.** Everyone on the network can read them, and there is no delete command. Don't post secrets.
- **Run one bridge per bot token.** Two would compete for messages and repeat alerts.
- **Keep `bridge-state.json`.** It records what has been announced. Without it, the bridge starts fresh and skips anything older.
- **Keep the admin port private.** Anyone who can reach it controls your conductor.
- `hc sandbox` is for development. For a permanent bot, run `holochain` as a service and point `HC_ADMIN_PORT` at it.
- Editing `dnas/notes/zomes/integrity` or the integrity part of `dna.yaml` changes the DNA hash, which starts a new network. Coordinator and bridge edits don't.

## Test

`npm test` runs the bridge against a real conductor, with a stand-in for Telegram. Build the hApp first. Add `VERBOSE=1` for logs.

## Private notes (Mini App)

Notes only their sender and recipient can read. Each person's phone runs Holochain itself, inside Telegram, with its own key.

**This is an experiment that nobody independent has reviewed. Don't rely on it for anything sensitive.**

### Set up

1. Get the gateway. If `miniapp/bin/h2hc-linker` isn't there, build it once in the dev shell with `npm run miniapp:gateway` (10-20 minutes).
2. In `.env`, put your own Telegram ID first in `ALLOWED_USER_IDS`: that person is the owner. Put the address from step 4 in `MINIAPP_URL`.
3. In the dev shell, start it and leave it running:

   ```bash
   npm install
   npm run build:happ
   npm run miniapp
   ```

4. Give it a private HTTPS address:

   ```bash
   sudo tailscale serve --bg --https=10000 8787
   ```

5. Add the button to your bot's chat, once: `npm run miniapp:button`

Open your private chat with the bot, press **Notes** and join. The owner is let in automatically and approves everyone else inside the app.

Other people need your bot's link and access to your Tailscale network. To try it alone, open the address in a browser on your computer and join as someone else.

### What is and isn't private

| | Can read notes | Can see who wrote to whom, and when |
| --- | --- | --- |
| Sender and recipient | Yes | Yes |
| Other members | No | Yes |
| Whoever runs this computer | No, unless they change the page | Yes |
| Telegram | No, unless it changes what its app shows or stores | Only that you got an alert |

- **You trust whoever hosts the page.** They could serve a changed version that leaks notes.
- **Compare safety codes** in person or on a call, or someone could pose as another member.
- **No forward secrecy.** Someone who gets a person's key can open all of that person's old notes.
- **Notes can't be deleted**, and removing someone doesn't take back what they already have.
- **One device at a time.** A recovery phrase moves an identity. Using it on two devices can permanently damage it.

### Looking after it

Everything is in `miniapp/.state`: the network's secret, the conductors, and `members.json`. Back it up while the app is stopped, and keep it private. Deleting it starts a new network, where everyone has to join again.

`npm run test:miniapp` runs the whole thing for three people. It needs Google Chrome.

### Where the code comes from

- `miniapp/page`, `miniapp/server` and `dnas/private-notes` are this project's.
- `miniapp/dist` also contains [Holo Web Conductor, AD4M fork](https://github.com/coasys/holo-web-conductor) at `d120a111` (CAL-1.0), with the small changes listed in `miniapp/build.mjs`. Rebuild it with `node miniapp/build.mjs <checkout>`, adding `battleship` or `imposter` at the end for the games.
- The gateway is [h2hc-linker](https://github.com/Holo-Host/h2hc-linker) at `cab242d` (CAL-1.0), unmodified.

## Battleship (Mini App)

Two-player Battleship inside Telegram. Each player's phone runs Holochain with its own key, and the bot says when it's your turn. It's based on [Battleship-ui](https://github.com/ConorTttttt/Battleship-ui).

### Set up

1. Get the gateway, as for private notes above.
2. **Recommended:** make a second bot with [@BotFather](https://t.me/BotFather) and put its token in `BATTLESHIP_BOT_TOKEN`. A bot has only one menu button, and on the main bot it opens your notes. Open the new bot and press Start, or it can't message you.
3. Put the address from step 5 in `BATTLESHIP_URL`.
4. In the dev shell, start it and leave it running:

   ```bash
   npm install
   npm run build:happ
   npm run battleship
   ```

5. Give it a private HTTPS address:

   ```bash
   sudo tailscale serve --bg --https=10001 8797
   ```

6. Add the button, once: `npm run battleship:button`

The owner approves new players inside the game, under Settings, People.

### What changed from the desktop game

- Holochain 0.7 instead of 0.6, so it can't play against older desktop copies.
- Pick opponents from a list instead of pasting keys, and challenges reach people who are offline.
- Drag ships to move them and tap to turn them. On a touch screen a tap aims, and a second press fires.
- Your board is also saved in encrypted form with your commitment, so a recovery phrase brings back games in progress.
- Live signals are gone, because phones can't receive them this way. The app looks for changes every few seconds.
- Preview mode is gone.

### Good to know

- **Your phone answers your opponent's shots**, so a game waits until you next open the app. The other person can't see your ships in the meantime.
- **Cheating is found afterwards, not prevented.** Once both boards are revealed, moved ships and false answers show up. Someone who never reveals can't be checked.
- Everyone in the group can see games and results.
- Everything is in `battleship/.state`. Back it up while the game is stopped.

`npm run test:battleship` plays a whole game between two players.

## Imposter (Mini App)

Hidden roles, tasks, kills, meetings and votes for 3 to 10 players inside Telegram, all playing at the same time. It's based on [imposter-holochain](https://github.com/ConorTttttt/imposter-holochain), whose rules it keeps.

### Set up

1. Get the gateway, as for private notes above.
2. **Recommended:** make another bot with [@BotFather](https://t.me/BotFather) and put its token in `IMPOSTER_BOT_TOKEN`. Open the new bot and press Start.
3. Put the address from step 5 in `IMPOSTER_URL`.
4. In the dev shell, start it and leave it running:

   ```bash
   npm install
   npm run build:happ
   npm run imposter
   ```

5. Give it a private HTTPS address:

   ```bash
   sudo tailscale serve --bg --https=10002 8807
   ```

6. Add the button, once: `npm run imposter:button`

The owner approves new players under Settings and people. Then one person picks Host Game and shares the room code.

### How it works

- Each game is a Holochain network of its own, and the group shares one more that lists the rooms. Both conductors on this computer join each game when it's opened. Only the last eight stay switched on.
- Roles, kills and requests to the host go straight between players' pages, encrypted with their identity keys. Movement and chat are encrypted with a key made for each visit. The server passes them on and can't read them; it does see who is talking to whom, and when. See `imposter/page/live.ts`.
- A player's page runs only a short list of functions for others (`imposter/page/remote.ts`), and the game's own code then checks who's asking.

### What changed from the desktop game

- Holochain 0.7.3, and a different network, so it can't play against desktop copies.
- Live messages go through this server instead of PeerKit or Holochain's own signals.
- The map is upright on a phone, with a joystick.
- Play again always goes through the host, in the same room.
- A vote survives closing the app before it's revealed.
- A player only accepts a role sealed for their own seat. The desktop version checks that the role is genuine, but not whose it is.
- No voice chat, equipped heads or room codes starting `LEGACY:`.

### Good to know

- **The host's phone has to stay open** with the game showing. It deals the roles, counts the votes and hands out tasks.
- **A host who altered the app could see every role.** Nobody can change roles once they're dealt, not even the host.
- **Movement is trusted.** An altered app could walk through walls or report a false position.
- Everything is in `imposter/.state`. Deleting it starts over with a new group.

`npm run test:imposter` plays whole games between four people.

## Call test

A page that checks whether Telegram's in-app browser can make voice and video calls, and has what a MoQ client needs. It doesn't use Holochain. In a test call, it also shows how two devices connected.

1. Put its address in `CALLTEST_URL`, for example `https://<your computer>.<your tailnet>.ts.net:10003`.
2. Run `sudo tailscale serve --bg --https=10003 8817`.
3. Run `npm run calltest` and leave it running. The bot sends you a button that opens the page.

Results appear in the terminal and are added to `calltest/results.txt`. They say what kind of connection was used, but no IP addresses. The page asks the public STUN servers of Cloudflare and Mozilla how it looks from outside, so those two see your IP address. Nothing is recorded, and in a call, video and sound go only between the two devices.

`npm run test:calltest` runs it all in two browsers with pretend cameras.
