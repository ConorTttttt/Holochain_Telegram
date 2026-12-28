import { Notebook, type Note } from "./notes";
import { MAX_NOTE_CHARS, safetyCode } from "./sealing";
import {
  action,
  body,
  checkDelivery,
  conductor,
  delivered,
  el,
  keys,
  me,
  message,
  people,
  run,
  save,
  saved,
  screen,
  showPhrase,
  when,
} from "./shell";

let notebook: Notebook;

// --- Contacts ---

const nameOf = (agent: string) => notebook.names.get(agent) ?? `Someone (…${agent.slice(-8)})`;
const isChecked = (agent: string) => saved.checked?.includes(agent) ?? false;
const isMember = (agent: string) => me.members.includes(agent);
const unreadFrom = (agent: string) => {
  const readUntil = saved.readUntil?.[agent] ?? 0;
  return (notebook.conversations.get(agent) ?? []).filter((n) => !n.mine && n.at.getTime() > readUntil).length;
};
const noteText = (note: Note) => note.text ?? "This note couldn't be opened";

function home(): void {
  const others = [...new Set([...me.members.filter((a) => notebook.names.has(a)), ...notebook.conversations.keys()])]
    .filter((agent) => agent !== notebook.me)
    .map((agent) => ({ agent, last: notebook.conversations.get(agent)?.at(-1) }))
    .sort(
      (a, b) =>
        (b.last?.at.getTime() ?? 0) - (a.last?.at.getTime() ?? 0) || nameOf(a.agent).localeCompare(nameOf(b.agent)),
    );

  const requests = me.people?.waiting.length ?? 0;
  screen(
    "Private notes",
    { update: home, actions: [el("button", { className: "plain", textContent: "Settings", onclick: settings })] },
    body(
      requests > 0 &&
        el(
          "div",
          { className: "notice" },
          el("p", {
            textContent: requests === 1 ? "Someone is asking to join." : `${requests} people are asking to join.`,
          }),
          el("button", { className: "primary wide", textContent: "Review", onclick: () => people(home) }),
        ),
      !saved.phraseSaved &&
        el(
          "div",
          { className: "notice" },
          el("p", { textContent: "Save your recovery phrase. Without it, losing this phone means losing your notes." }),
          el("button", { className: "wide", textContent: "Show recovery phrase", onclick: () => showPhrase(home) }),
        ),
      others.length === 0
        ? el("p", {
            className: "muted",
            textContent: "Nobody else is here yet. When someone joins, they'll appear here.",
          })
        : el(
            "ul",
            { className: "rows" },
            ...others.map(({ agent, last }) => {
              const unread = unreadFrom(agent);
              return el(
                "li",
                {},
                el(
                  "button",
                  { className: "contact", onclick: () => conversation(agent) },
                  el("span", { className: "name", textContent: nameOf(agent) }),
                  last ? el("time", { textContent: when(last.at) }) : el("span"),
                  el("span", {
                    className: "last",
                    textContent: last ? `${last.mine ? "You: " : ""}${noteText(last)}` : "No notes yet",
                  }),
                  unread > 0 &&
                    el("span", { className: "unread", textContent: String(unread), ariaLabel: `${unread} unread` }),
                ),
              );
            }),
          ),
    ),
  );
}

function conversation(agent: string): void {
  const thread = el("ul", { className: "thread" });
  const scroller = body(thread);
  const input = el("textarea", {
    rows: 1,
    placeholder: "Write a private note",
    ariaLabel: "Write a private note",
    maxLength: MAX_NOTE_CHARS,
  });
  const problem = el("p", { className: "error", role: "alert" });
  const send = el("button", { className: "primary", textContent: "Send" });

  const update = () => {
    const notes = notebook.conversations.get(agent) ?? [];
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    thread.replaceChildren(
      ...(notes.length === 0
        ? [el("li", { className: "gap", textContent: `Only you and ${nameOf(agent)} can read what you write here.` })]
        : []),
      ...notes.map((note) =>
        el(
          "li",
          { className: `${note.mine ? "mine" : ""} ${note.text === null ? "broken" : ""}` },
          noteText(note),
          el("time", { textContent: when(note.at) }),
        ),
      ),
      ...(!delivered && notes.at(-1)?.mine
        ? [el("li", { className: "gap", textContent: "Not delivered yet. Keep the app open." })]
        : []),
    );
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
    const latest = notes.at(-1);
    if (latest) save({ readUntil: { ...saved.readUntil, [agent]: latest.at.getTime() } });
    send.disabled = input.disabled = !isMember(agent);
    if (!isMember(agent)) input.placeholder = `${nameOf(agent)} is no longer a member`;
  };
  send.onclick = async () => {
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    problem.textContent = "";
    try {
      await notebook.send(agent, text);
      input.value = "";
      await checkDelivery();
      await notebook.refresh();
      scroller.scrollTop = scroller.scrollHeight;
    } catch (err) {
      problem.textContent = `Not sent. ${message(err)}`;
    }
    update();
    input.focus();
  };

  screen(
    nameOf(agent),
    {
      back: home,
      update,
      actions: [
        el("button", {
          className: "plain",
          textContent: isChecked(agent) ? "Checked ✓" : "Check",
          ariaLabel: "Safety code",
          onclick: () => void safety(agent),
        }),
      ],
    },
    scroller,
    problem,
    el("div", { className: "compose" }, input, send),
  );
  update();
  scroller.scrollTop = scroller.scrollHeight;
}

async function safety(agent: string): Promise<void> {
  const groups = await safetyCode(notebook.me, agent);
  const checked = saved.checked ?? [];
  const mark = (value: string[]) => {
    save({ checked: value });
    conversation(agent);
  };
  screen(
    "Safety code",
    { back: () => conversation(agent) },
    body(
      el("p", {
        textContent: `Compare this with ${nameOf(agent)}, in person or on a call. If it matches on both devices, nobody is pretending to be either of you.`,
      }),
      el("div", { className: "code" }, ...groups.map((g) => el("span", { textContent: g }))),
      isChecked(agent)
        ? el("button", {
            className: "wide",
            textContent: "Remove the check mark",
            onclick: () => mark(checked.filter((a) => a !== agent)),
          })
        : el("button", {
            className: "primary wide",
            textContent: "They match",
            onclick: () => mark([...checked, agent]),
          }),
      el("p", { className: "muted" }),
      el("p", { className: "muted", textContent: "If they don't match, stop, and don't send anything private." }),
    ),
  );
}

// --- Settings ---

function settings(): void {
  screen(
    "Settings",
    { back: home },
    body(
      el("p", { textContent: `You're ${nameOf(notebook.me)}.` }),
      el("p", { className: "muted", textContent: `Your key ends in ${notebook.me.slice(-8)}` }),
      me.owner && el("button", { className: "wide", textContent: "People", onclick: () => people(home) }),
      el("button", { className: "wide", textContent: "Show recovery phrase", onclick: () => showPhrase(home) }),
      el("h2", { textContent: "What stays private" }),
      el("p", { textContent: "Only you and the other person can read a note. The server and Telegram can't." }),
      el("p", {
        textContent: "Others in the group can still see who sent notes to whom, and when. Notes can't be deleted.",
      }),
      el("p", {
        className: "muted",
        textContent:
          "This is an experiment that nobody independent has reviewed. Don't rely on it for anything sensitive.",
      }),
    ),
  );
}

run({
  title: "Private notes",
  storageKey: "notes",
  zome: "private_notes",
  intro: "Write notes that only you and one other person can read. They're locked on this device before they're sent.",
  moves: "notes",
  refreshMs: 4000,
  firstVisit: async (name) => {
    notebook ??= new Notebook(conductor, keys);
    await notebook.setName(name);
  },
  refresh: () => {
    notebook ??= new Notebook(conductor, keys);
    return notebook.refresh();
  },
  open: home,
});
