/**
 * The parts every Mini App here shares: joining, approval, starting Holochain,
 * recovery, and managing people. An app supplies its words and its own screens.
 */
import "./browser-shim";
import { Conductor, Keys } from "./conductor";
import { askToJoin, checkIn, decide, getNetwork, type Me } from "./server";
import { loadKeyLock, telegram } from "./telegram";

export type AppDefinition = {
  title: string;
  /** Names this app's saved settings on the device */
  storageKey: string;
  zome: string;
  /** Shown above the name box */
  intro: string;
  /** Finishes "This moves your identity and …" */
  moves: string;
  refreshMs: number;
  /** Runs once per identity, with the chosen name. */
  firstVisit?(name: string): Promise<void>;
  /** Called whenever one of the shared screens takes over. */
  onScreen?(): void;
  /** Shows the app's main screen. */
  open(): void | Promise<void>;
  /** Looks for anything new. Return true to redraw. */
  refresh(): Promise<boolean>;
};
let app: AppDefinition;

// --- What this device remembers between visits. Never put secrets here. ---

type Saved = {
  hasKey?: boolean;
  name?: string;
  profileSet?: boolean;
  /** Set from the moment a recovery phrase is entered until the history is back. Nothing may be written meanwhile. */
  recovering?: boolean;
  phraseSaved?: boolean;
  /** This identity was moved here from another device. */
  restored?: boolean;
  checked?: string[];
  readUntil?: Record<string, number>;
};
let network = "";
export let saved: Saved = {};
const savedKey = () => `${app.storageKey}:${network}`;
const loadSaved = () => (saved = JSON.parse(localStorage.getItem(savedKey()) ?? "{}") as Saved);
export const save = (changes: Saved) => localStorage.setItem(savedKey(), JSON.stringify(Object.assign(saved, changes)));

// --- Building the page. Text always goes in as text, never as HTML. ---

export type Child = Node | string | false | null | undefined;
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Child[]
) {
  const node: HTMLElementTagNameMap[K] = document.createElement(tag);
  Object.assign(node, props as object);
  (node as HTMLElement).append(...children.filter((c): c is Node | string => Boolean(c)));
  return node;
}

const root = document.querySelector<HTMLElement>("#app")!;
let goBack: (() => void) | undefined;
/** Points Telegram's own back button somewhere, or hides it. */
export function setBack(back: (() => void) | undefined): void {
  goBack = back;
  telegram?.BackButton?.[back ? "show" : "hide"]();
}
/** Called after new notes, names or requests arrive, to update whatever is showing. */
let onUpdate: () => void = () => {};

export function screen(
  title: string,
  options: { back?: () => void; actions?: Child[]; update?: () => void },
  ...content: Child[]
): void {
  app.onScreen?.();
  setBack(options.back);
  onUpdate = options.update ?? (() => {});
  const back =
    goBack && !telegram?.BackButton && el("button", { className: "plain", textContent: "Back", onclick: goBack });
  root.replaceChildren(
    el("header", {}, back, el("h1", { textContent: title }), ...(options.actions ?? [])),
    ...content.filter((c): c is Node => c instanceof Node),
  );
}
export const body = (...children: Child[]) => el("div", { className: "body" }, ...children);
export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A button that can't be pressed twice, and shows what went wrong beside it. */
export function action(label: string, run: () => Promise<void>, className = "primary wide"): HTMLElement {
  const problem = el("p", { className: "error", role: "alert" });
  const button = el("button", { className, textContent: label });
  button.onclick = async () => {
    button.disabled = true;
    problem.textContent = "";
    try {
      await run();
    } catch (err) {
      problem.textContent = message(err);
    }
    button.disabled = false;
  };
  return el("div", {}, button, problem);
}

export function when(at: Date): string {
  const today = new Date().toDateString() === at.toDateString();
  return at.toLocaleString(
    undefined,
    today ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short" },
  );
}

// --- Starting up ---

let keyLock: Uint8Array;
export let keys: Keys;
export let conductor: Conductor;
export let me: Me;
/** False while something written here hasn't reached the conductors. */
export let delivered = true;

const loading = (text: string) =>
  screen(app.title, {}, body(el("p", { className: "muted", textContent: text, role: "status" })));

export function failed(err: unknown): void {
  console.error(err);
  screen(
    app.title,
    {},
    body(
      el("p", { className: "error", role: "alert", textContent: message(err) }),
      action("Try again", async () => location.reload()),
    ),
  );
}

async function begin(): Promise<void> {
  loading("Opening…");
  network = await getNetwork();
  loadSaved();
  ({ secret: keyLock } = await loadKeyLock(saved.hasKey ?? false));
  keys = await Keys.open(keyLock, network);
  if (!(await keys.exists())) return welcome();
  await startConductor();
}

async function startConductor(): Promise<void> {
  loading("Starting Holochain…");
  const response = await fetch("app.happ");
  if (!response.ok) throw new Error("Couldn't download the app");
  conductor = await Conductor.start(new Uint8Array(await response.arrayBuffer()), app.zome, network, keyLock, keys);
  me = await checkIn(conductor.agent);
  await enter();
}

async function enter(): Promise<void> {
  if (me.status === "unknown" && saved.name) me = await askToJoin(conductor.agent, saved.name);
  if (me.status !== "approved") return waiting();

  loading("Connecting…");
  await conductor.connect(location.origin);
  await until(40, "Couldn't connect. Check your connection and try again.", () => conductor.connected());
  if (saved.recovering) {
    loading("Rebuilding your history. This can take a minute…");
    await conductor.recoverHistory();
    save({ recovering: false, restored: true, profileSet: true, phraseSaved: true });
  }
  if (!saved.profileSet) {
    await app.firstVisit?.(saved.name!);
    save({ profileSet: true });
  }
  loading("Loading…");
  await app.refresh();
  await app.open();
  void keepUpToDate();
}

export async function until(seconds: number, problem: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(problem);
    await new Promise((done) => setTimeout(done, 500));
  }
}

export async function checkDelivery(): Promise<void> {
  delivered = await conductor.allDelivered();
}

async function keepUpToDate(): Promise<void> {
  for (;;) {
    await new Promise((done) => setTimeout(done, app.refreshMs));
    if (document.hidden) continue;
    try {
      const before = JSON.stringify([me, delivered]);
      me = await checkIn(conductor.agent);
      if (me.status !== "approved") return waiting();
      await conductor.retryPublishing();
      await checkDelivery();
      if ((await app.refresh()) || JSON.stringify([me, delivered]) !== before) onUpdate();
    } catch (err) {
      await checkDelivery();
      onUpdate();
      console.warn("Refresh failed, will retry:", err);
    }
  }
}

// --- Joining ---

function welcome(): void {
  const name = el("input", { id: "name", maxLength: 40, autocomplete: "off" });
  screen(
    app.title,
    {},
    body(
      el("p", { textContent: app.intro }),
      el("label", { htmlFor: "name", textContent: "Your name" }),
      name,
      el("p", { className: "muted", textContent: "Everyone in the group can see your name." }),
      action("Join", async () => {
        const chosen = name.value.trim();
        if (!chosen) throw new Error("Enter a name first");
        await keys.create();
        save({ hasKey: true, name: chosen });
        await startConductor().catch(failed);
      }),
      el("button", { className: "plain wide", textContent: "I have a recovery phrase", onclick: restore }),
    ),
  );
}

function restore(): void {
  const phrase = el("textarea", { id: "phrase", rows: 4, autocapitalize: "none", spellcheck: false });
  screen(
    "Restore",
    { back: welcome },
    body(
      el("p", { textContent: `This moves your identity and ${app.moves} to this device.` }),
      el(
        "div",
        { className: "notice" },
        el("p", {
          textContent: "Stop using the app on your old device first. Using both can permanently damage your account.",
        }),
      ),
      el("label", { htmlFor: "phrase", textContent: "Your 24 words" }),
      phrase,
      action("Restore", async () => {
        const words = phrase.value.trim().toLowerCase().split(/\s+/);
        if (words.length !== 24)
          throw new Error(`A recovery phrase has 24 words. You entered ${phrase.value.trim() ? words.length : 0}.`);
        // Recorded first, so a crash can't leave a restored key free to write before its history is back
        save({ recovering: true });
        try {
          await keys.restore(words.join(" "));
        } catch {
          save({ recovering: false });
          throw new Error("Those words aren't a valid recovery phrase. Check the spelling and order.");
        }
        save({ hasKey: true, name: saved.name ?? "Restored" });
        await startConductor().catch(failed);
      }),
    ),
  );
}

function waiting(): void {
  let watching = true;
  screen(
    app.title,
    {},
    body(
      el("p", {
        textContent:
          "You've asked to join. The owner needs to approve you, and this page will open by itself when they do.",
      }),
      el("p", {
        className: "muted",
        textContent: `To help them recognise you, your key ends in ${conductor.agent.slice(-8)}.`,
      }),
    ),
  );
  const check = async () => {
    if (!watching) return;
    try {
      me = await checkIn(conductor.agent);
      if (me.status === "unknown") {
        watching = false;
        return screen(
          app.title,
          {},
          body(
            el("p", { textContent: "You're not a member of this group." }),
            action("Ask to join", async () => {
              me = await askToJoin(conductor.agent, saved.name ?? "Someone");
              await enter().catch(failed);
            }),
          ),
        );
      }
      if (me.status === "approved") {
        watching = false;
        // A fresh start is the simplest way back in after having been removed
        return location.reload();
      }
    } catch (err) {
      console.warn("Couldn't check, will retry:", err);
    }
    setTimeout(check, 3000);
  };
  setTimeout(check, 3000);
}

export function showPhrase(back: () => void): void {
  screen(
    "Recovery phrase",
    { back },
    body(
      el("p", { textContent: `These 24 words bring back your identity and ${app.moves} on another device.` }),
      el(
        "div",
        { className: "notice" },
        el("p", {
          textContent:
            "Anyone who has them can act as you and open anything that's private to you. Write them on paper, and don't photograph or send them.",
        }),
      ),
      action("Show the words", async () => {
        const words = (await keys.phrase()).split(" ");
        screen(
          "Recovery phrase",
          { back },
          body(
            el("ol", { className: "phrase" }, ...words.map((w) => el("li", { textContent: w }))),
            el("button", {
              className: "primary wide",
              textContent: "I've written them down",
              onclick: () => {
                save({ phraseSaved: true });
                back();
              },
            }),
          ),
        );
      }),
    ),
  );
}

export function people(back: () => void): void {
  const { waiting = [], approved = [] } = me.people ?? {};
  const describe = (p: { agent: string; name: string; telegram: string | null }) =>
    el(
      "div",
      {},
      el("strong", { textContent: p.name }),
      el("br"),
      el("span", {
        className: "muted",
        textContent: `${p.telegram ?? "Not confirmed by Telegram"}, key …${p.agent.slice(-8)}`,
      }),
    );
  const choose = (agent: string, what: "approve" | "decline" | "remove") => async () => {
    me = await decide(agent, what).then(() => checkIn(conductor.agent));
    people(back);
  };
  screen(
    "People",
    { back, update: () => people(back) },
    body(
      waiting.length > 0 && el("h2", { textContent: "Asking to join" }),
      ...waiting.map((p) =>
        el(
          "div",
          { className: "notice" },
          describe(p),
          p.telegram
            ? false
            : el("p", {
                className: "muted",
                textContent: "Ask them for the last 8 characters of their key before approving.",
              }),
          action("Approve", choose(p.agent, "approve")),
          action("Decline", choose(p.agent, "decline"), "wide"),
        ),
      ),
      el("h2", { textContent: "Members" }),
      ...approved.map((p) =>
        el(
          "div",
          { className: "person" },
          describe(p),
          p.agent !== conductor.agent &&
            el("button", {
              className: "plain danger",
              textContent: "Remove",
              onclick: () => confirmRemoval(p.agent, p.name, back),
            }),
        ),
      ),
    ),
  );
}

function confirmRemoval(agent: string, name: string, back: () => void): void {
  screen(
    `Remove ${name}?`,
    { back: () => people(back) },
    body(
      el("p", {
        textContent:
          "They'll be disconnected and can't send or receive anything new. They keep anything already on their device.",
      }),
      action(
        "Remove",
        async () => {
          await decide(agent, "remove");
          me = await checkIn(conductor.agent);
          people(back);
        },
        "danger wide",
      ),
    ),
  );
}

/** Call once, when the page loads. */
export function run(definition: AppDefinition): void {
  app = definition;
  telegram?.ready();
  telegram?.expand();
  telegram?.BackButton?.onClick(() => goBack?.());
  begin().catch(failed);
}
