import { body, conductor, el, me, people, run, screen, showPhrase } from "../../miniapp/page/shell";
import { getNetwork } from "../../miniapp/page/server";
import { play } from "./play";
import { setStage } from "./stage";

let started = false;

async function open(): Promise<void> {
  if (!started) {
    started = true;
    await play(await getNetwork(), settings);
  }
  setStage("game");
}

function settings(): void {
  screen(
    "Settings",
    { back: () => void open() },
    body(
      me.owner && el("button", { className: "wide", textContent: "People", onclick: () => people(settings) }),
      el("button", { className: "wide", textContent: "Show recovery phrase", onclick: () => showPhrase(settings) }),
      el("h2", { textContent: "How it stays fair" }),
      el("p", {
        textContent:
          "Roles are sealed before anyone learns theirs, and opened when the game ends, so nobody can change them. Votes are sealed until everyone has voted.",
      }),
      el("p", {
        textContent:
          "The host's phone deals the roles, so a host who altered the app could look at them. It also has to stay open for the game to go on.",
      }),
      el("p", { className: "muted", textContent: `Your key ends in ${conductor.agent.slice(-8)}.` }),
    ),
  );
}

run({
  title: "Imposter",
  storageKey: "imposter",
  zome: "game",
  intro: "Find the impostor before they get you. For 3 to 10 players, all playing at the same time.",
  moves: "place in the group",
  refreshMs: 5000,
  onScreen: () => setStage("shell"),
  open,
  refresh: () => Promise.resolve(false),
});
