import {
  body,
  checkDelivery,
  conductor,
  delivered,
  el,
  keys,
  me,
  people,
  run,
  screen,
  showPhrase,
} from "../../miniapp/page/shell";
import { BattleshipClient } from "./client";
import { refreshAll, setOnline, show, start } from "./game";
import { setStage } from "./stage";

let started = false;

function open(): void {
  setStage("game");
  show();
}

function settings(): void {
  screen(
    "Settings",
    { back: open },
    body(
      me.owner && el("button", { className: "wide", textContent: "People", onclick: () => people(settings) }),
      el("button", { className: "wide", textContent: "Show recovery phrase", onclick: () => showPhrase(settings) }),
      el("h2", { textContent: "How it stays fair" }),
      el("p", {
        textContent:
          "Before the first shot, each player publishes a sealed fingerprint of their board. After the game both boards are opened and checked against it, so moving a ship or lying about a hit shows up.",
      }),
      el("p", { textContent: "Your device answers your opponent's shots for you, but only while the app is open." }),
      el("p", { className: "muted", textContent: "Everyone in the group can see the games and their results." }),
    ),
  );
}

run({
  title: "Battleship",
  storageKey: "battleship",
  zome: "battleship",
  intro: "Two-player Battleship. Take your shot, close the app, and come back when it's your turn.",
  moves: "games",
  refreshMs: 3000,
  onScreen: () => setStage("shell"),
  open,
  refresh: async () => {
    if (!started) {
      start(new BattleshipClient(conductor, keys), settings);
      started = true;
    }
    await refreshAll();
    await checkDelivery();
    setOnline(delivered);
    return false;
  },
});
