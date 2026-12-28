/**
 * Battleship UI.
 *
 * The flow the screens follow is the commit-reveal scheme itself:
 *
 *   lobby -> setup (publish SHA-256 of the fleet) -> play (fire and answer)
 *         -> reveal (publish the fleet and salt) -> verify (replay and audit)
 *
 * Two rules shape the code:
 *
 * 1. The DHT is the record. `GameState` is re-read after every action and
 *    on a timer; nothing is inferred from what we just did.
 * 2. Incoming shots are answered automatically from the local board. A prompt
 *    asking the player "was that a hit?" would be a prompt asking whether to
 *    cheat.
 */

import { encodeHashToBase64, type ActionHash, type AgentPubKey } from "@holochain/client";

import { BattleshipClient, computeBoardHash, randomFleet, randomSalt } from "./client";
import { LocalGame, sameAgent, type SecretBoard } from "./game-state";
import { cellAt, drawBoard } from "./board-canvas";
import { initTheme, toggleTheme, getTheme } from "./theme";
import { toast, cleanError } from "./toast";
import { agentBadge, pill, relativeTime, shortHash } from "./ui-helpers";
import {
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  shipSize,
  validateFleet,
  type BattleshipSignal,
  type GameState,
  type GameVerification,
  type ShipPlacement,
  type ShipType,
} from "./types";
import {
  SHIP_LABELS,
  classifyLogMessage,
  computeEnemyFleetTracker,
  computeFleetStatus,
  computeMatchSummary,
  findSunkShipAt,
  formatTurnLabel,
  shipSilhouetteSvg,
  stepGridCoord,
  summarizeShots,
  upsertCombatLog,
  type CombatLogEntry,
  type CombatLogKind,
} from "./fleet-status";
import { initSound, isMuted, playHit, playMiss, playSunk, playTurnStart, toggleMute } from "./sound";
import { me, setBack } from "../../miniapp/page/shell";

initTheme();
initSound();

/** What this player called themselves when they joined. */
const playerName = (key: AgentPubKey): string =>
  me.names[encodeHashToBase64(key)] ?? `Player …${encodeHashToBase64(key).slice(-4)}`;

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const el = {
  liveDot: $<HTMLSpanElement>("live-dot"),
  rolePills: $<HTMLSpanElement>("role-pills"),
  peer: $<HTMLSpanElement>("peer"),
  peerText: $<HTMLSpanElement>("peer-text"),
  soundToggle: $<HTMLButtonElement>("sound-toggle"),
  themeToggle: $<HTMLButtonElement>("theme-toggle"),
  lobby: $<HTMLElement>("lobby"),
  gamesList: $<HTMLDivElement>("games-list"),
  playersList: $<HTMLDivElement>("players-list"),
  finishedPanel: $<HTMLElement>("finished-panel"),
  finishedList: $<HTMLDivElement>("finished-list"),
  toLobby: $<HTMLButtonElement>("to-lobby"),
  setupToLobby: $<HTMLButtonElement>("setup-to-lobby"),
  fire: $<HTMLButtonElement>("fire"),
  setup: $<HTMLElement>("setup"),
  setupStatus: $<HTMLSpanElement>("setup-status"),
  setupBoard: $<HTMLCanvasElement>("setup-board"),
  shuffle: $<HTMLButtonElement>("shuffle"),
  commit: $<HTMLButtonElement>("commit"),
  setupHint: $<HTMLSpanElement>("setup-hint"),
  play: $<HTMLElement>("play"),
  playTitle: $<HTMLHeadingElement>("play-title"),
  opponentLine: $<HTMLDivElement>("opponent-line"),
  targetHint: $<HTMLDivElement>("target-hint"),
  postgameSummary: $<HTMLDivElement>("postgame-summary"),
  verifyBadge: $<HTMLDivElement>("verify-badge"),
  matchStats: $<HTMLDivElement>("match-stats"),
  boards: $<HTMLDivElement>("boards"),
  targetCardTitle: $<HTMLHeadingElement>("target-card-title"),
  targetMeta: $<HTMLDivElement>("target-meta"),
  fleetMeta: $<HTMLDivElement>("fleet-meta"),
  targetFrame: $<HTMLDivElement>("target-frame"),
  targetKbdHint: $<HTMLDivElement>("target-kbd-hint"),
  targetSrStatus: $<HTMLSpanElement>("target-sr-status"),
  enemyFleetTracker: $<HTMLDivElement>("enemy-fleet-tracker"),
  fleetStatus: $<HTMLDivElement>("fleet-status"),
  myBoard: $<HTMLCanvasElement>("my-board"),
  targetBoard: $<HTMLCanvasElement>("target-board"),
  reveal: $<HTMLButtonElement>("reveal"),
  verify: $<HTMLButtonElement>("verify"),
  rematch: $<HTMLButtonElement>("rematch"),
  newGame: $<HTMLButtonElement>("new-game"),
  verification: $<HTMLElement>("verification"),
  activity: $<HTMLElement>("activity"),
  activityToggle: $<HTMLButtonElement>("activity-toggle"),
  logCount: $<HTMLSpanElement>("log-count"),
  log: $<HTMLDivElement>("log"),
};

let logEntries: CombatLogEntry[] = [];

function log(message: string, kind?: CombatLogKind, opts: { turn?: number | null; key?: string } = {}): void {
  const classified = classifyLogMessage(message, kind);
  logEntries = upsertCombatLog(logEntries, {
    turnLabel: formatTurnLabel(opts.turn),
    message,
    kind: classified.kind,
    coordinate: classified.coordinate,
    key: opts.key,
  });
  renderLog();
}

const LOG_TAG_LABELS: Record<CombatLogKind, string> = {
  hit: "HIT",
  sunk: "SUNK",
  miss: "MISS",
  fire: "SALVO",
  incoming: "INCOMING",
  system: "SYS",
};

/** Highlight grid coordinates like A6 / C7 cleanly inside combat log text. */
function buildLogBody(message: string): HTMLSpanElement {
  const body = document.createElement("span");
  body.className = "log-body";
  const parts = message.split(/\b([A-J][0-9])\b/g);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      const token = document.createElement("span");
      token.className = "log-coord";
      token.textContent = part;
      body.appendChild(token);
    } else {
      body.appendChild(document.createTextNode(part));
    }
  }
  return body;
}

function renderLog(): void {
  el.logCount.textContent =
    logEntries.length === 0 ? "0 events" : `${logEntries.length} event${logEntries.length === 1 ? "" : "s"}`;

  if (logEntries.length === 0) {
    el.log.innerHTML = '<div class="empty">No combat events recorded yet.</div>';
    return;
  }
  el.log.replaceChildren(
    ...logEntries.map((e) => {
      const row = document.createElement("div");
      row.className = `log-row kind-${e.kind}`;
      const turn = document.createElement("span");
      turn.className = "log-turn";
      turn.textContent = e.turnLabel;
      const tag = document.createElement("span");
      tag.className = `log-tag ${e.kind}`;
      tag.textContent = LOG_TAG_LABELS[e.kind];
      row.append(turn, tag, buildLogBody(e.message));
      return row;
    }),
  );
}

/** Short base64 label for a hash, monospace-ready. */
function short(hash: Uint8Array): string {
  return shortHash(hash, 8);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let client: BattleshipClient;
let game: LocalGame | null = null;
/** Fleet being arranged during setup, before it is locked in. */
let draftFleet: ShipPlacement[] = randomFleet();
/** The ship currently picked up and following the pointer, if any. */
let carrying: ShipType | null = null;
let carryHorizontal = true;
let hover: { row: number; col: number } | null = null;
/** Keyboard focus & pointer tracking on Target Grid so both input modes stay synced. */
let kbdFocused = false;
let pointerOnTarget = false;
/** Opponent's fleet, known only after they reveal. */
let opponentFleet: ShipPlacement[] = [];
let lastVerification: GameVerification | null = null;
/** Guard against two refreshes racing each other. */
let refreshing = false;
/** The cell chosen by touch, waiting for a second tap or the Fire button. */
let aim: { row: number; col: number } | null = null;
/** Track our last fired coordinate so shotResultReceived logs exact coordinate. */
let lastFiredCoordinate: string | null = null;
/** Track phase transitions so sonar turn-start chime plays only on genuine turn start. */
let lastPhase: LocalGame["phase"] | null = null;
let suppressTurnAudio = true;

/**
 * Where the secret board lives between reloads.
 *
 * Only this browser ever sees it. Losing it means being unable to reveal,
 * which reads to the opponent exactly like refusing to.
 */
function storageKey(gameHash: ActionHash): string {
  return `battleship:board:${encodeHashToBase64(gameHash)}`;
}

function saveBoard(gameHash: ActionHash, board: SecretBoard): void {
  try {
    localStorage.setItem(storageKey(gameHash), JSON.stringify({ ships: board.ships, salt: Array.from(board.salt) }));
  } catch {
    log("Warning: could not save your board locally; do not reload this tab", "system");
  }
}

function loadBoard(gameHash: ActionHash): SecretBoard | null {
  try {
    const raw = localStorage.getItem(storageKey(gameHash));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ships: ShipPlacement[]; salt: number[] };
    return { ships: parsed.ships, salt: new Uint8Array(parsed.salt) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Fleet placement (setup screen)
// ---------------------------------------------------------------------------

/** Does `ship` fit on the grid without touching any ship in `others`? */
function fits(ship: ShipPlacement, others: ShipPlacement[]): boolean {
  const cells = shipCells(ship);
  if (!cells) return false;
  const taken = new Set<string>();
  for (const o of others) {
    for (const c of shipCells(o) ?? []) taken.add(`${c.row},${c.col}`);
  }
  return cells.every((c) => !taken.has(`${c.row},${c.col}`));
}

/** The ship being carried, positioned at the current hover cell. */
function carriedGhost(): ShipPlacement | null {
  if (!carrying || !hover) return null;
  return {
    shipType: carrying,
    row: hover.row,
    col: hover.col,
    horizontal: carryHorizontal,
  };
}

/** The ship being dragged, and where to put it back if it can't be dropped. */
let drag: { original: ShipPlacement; grabbed: number; start: string; moved: boolean } | null = null;

/** Moves a ship's bow so that the whole ship is on the grid. */
function keepOnGrid(ship: ShipPlacement): ShipPlacement {
  const limit = GRID_SIZE - shipSize(ship.shipType);
  return {
    ...ship,
    row: Math.max(0, Math.min(ship.row, ship.horizontal ? GRID_SIZE - 1 : limit)),
    col: Math.max(0, Math.min(ship.col, ship.horizontal ? limit : GRID_SIZE - 1)),
  };
}

function pickUpAt(row: number, col: number): boolean {
  for (const [index, ship] of draftFleet.entries()) {
    const grabbed = (shipCells(ship) ?? []).findIndex((c) => c.row === row && c.col === col);
    if (grabbed === -1) continue;
    draftFleet = draftFleet.filter((_, i) => i !== index);
    drag = { original: ship, grabbed, start: `${row},${col}`, moved: false };
    carrying = ship.shipType;
    carryHorizontal = ship.horizontal;
    hover = { row: ship.row, col: ship.col };
    return true;
  }
  return false;
}

function dragTo(row: number, col: number): void {
  if (!drag || !carrying) return;
  if (`${row},${col}` !== drag.start) drag.moved = true;
  const offset = drag.grabbed;
  const { row: bowRow, col: bowCol } = keepOnGrid({
    shipType: carrying,
    horizontal: carryHorizontal,
    row: carryHorizontal ? row : row - offset,
    col: carryHorizontal ? col - offset : col,
  });
  hover = { row: bowRow, col: bowCol };
}

/** Ends a drag. A press that never moved turns the ship instead. */
function letGo(): void {
  if (!drag || !carrying || !hover) return;
  const { original, moved } = drag;
  const wanted = moved
    ? { shipType: carrying, ...hover, horizontal: carryHorizontal }
    : keepOnGrid({ ...original, horizontal: !original.horizontal });
  const ok = fits(wanted, draftFleet);
  if (!ok) toast(moved ? "Ships can't overlap" : "No room to turn here. Move it first.", "info");
  draftFleet = [...draftFleet, ok ? wanted : original];
  drag = null;
  carrying = null;
  hover = null;
}

/** Reset the draft to a fresh random legal fleet. */
function shuffleDraft(): void {
  draftFleet = randomFleet();
  carrying = null;
  render();
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function finishedPhase(): boolean {
  return game?.phase === "reveal" || game?.phase === "complete";
}

const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

let pulseStart = 0;
let pulseRaf = 0;

/** Current 0..1 pulse phase (~1.4s period), or undefined under reduced motion. */
function pulsePhase(): number | undefined {
  if (reducedMotion) return undefined;
  if (!pulseStart) pulseStart = performance.now();
  return ((performance.now() - pulseStart) / 1400) % 1;
}

/** Keep a light rAF loop going only while a shot is awaiting its answer. */
function runPulse(active: boolean): void {
  if (reducedMotion) return;
  if (active && !pulseRaf) {
    const tick = () => {
      pulseRaf = 0;
      if (game && !refreshing) render();
    };
    pulseRaf = requestAnimationFrame(() => setTimeout(tick, 66));
  } else if (!active && pulseRaf) {
    cancelAnimationFrame(pulseRaf);
    pulseRaf = 0;
  }
}

const CONDITION_LABEL = {
  intact: "Intact",
  damaged: "Damaged",
  sunk: "Sunk",
} as const;

/** Render the visual Ship Status Roster below Your Fleet. */
function renderFleetRoster(ships: ShipPlacement[], shots: Map<string, boolean | null>): void {
  const summary = computeFleetStatus(ships, shots);

  // Header inline readout ("4 of 5 afloat")
  el.fleetMeta.textContent =
    summary.afloatCount === 0 ? "All vessels sunk" : `${summary.afloatCount} of ${summary.totalCount} afloat`;

  const rows = summary.ships.map((item) => {
    const row = document.createElement("div");
    row.className = `roster-row ${item.condition}`;
    row.dataset.ship = item.shipType;
    row.dataset.condition = item.condition;

    const art = document.createElement("span");
    art.className = "roster-ship-art";
    art.innerHTML = shipSilhouetteSvg(item.shipType, item.size);

    const name = document.createElement("span");
    name.className = "roster-name";
    name.textContent = item.label;

    const pips = document.createElement("span");
    pips.className = "roster-pips";
    pips.setAttribute("aria-label", `${item.label}: ${item.size - item.hits} of ${item.size} hull segments intact`);
    for (const isSegmentHit of item.segments) {
      const pip = document.createElement("span");
      pip.className = isSegmentHit ? "roster-pip hit" : "roster-pip";
      pips.appendChild(pip);
    }

    const state = document.createElement("span");
    state.className = "roster-state";
    state.textContent = CONDITION_LABEL[item.condition];

    row.append(art, name, pips, state);
    return row;
  });

  el.fleetStatus.replaceChildren(...rows);
}

/** Confirmed sunk enemy vessels. Unknown until the opponent reveals. */
function confirmedSunkEnemyShips(): ShipPlacement[] {
  if (!game) return [];
  if (opponentFleet.length > 0) {
    const fired = game.firedAt;
    return opponentFleet.filter((ship) => {
      const cells = shipCells(ship) ?? [];
      return cells.length > 0 && cells.every((c) => fired.get(formatCoordinate(c.row, c.col)) === true);
    });
  }
  return [];
}

/** Render the compact single-row Enemy Fleet indicator inside the Target Grid card. */
function renderEnemyFleetTracker(sunkEnemyShips: ShipPlacement[]): void {
  // Hits don't say which ship they landed on, so there's nothing true to show before the reveal
  el.enemyFleetTracker.classList.toggle("hidden", opponentFleet.length === 0);
  const items = computeEnemyFleetTracker(sunkEnemyShips);
  const remaining = items.filter((s) => !s.sunk).length;

  const label = document.createElement("span");
  label.className = "enemy-tracker-label";
  label.textContent = `Enemy Fleet · ${remaining}/${items.length}`;

  const list = document.createElement("div");
  list.className = "enemy-tracker-ships";

  for (const item of items) {
    const chip = document.createElement("span");
    chip.className = item.sunk ? "enemy-ship-item sunk" : "enemy-ship-item";
    chip.dataset.ship = item.shipType;
    chip.dataset.sunk = String(item.sunk);
    chip.title = `${item.label} (${item.size}) — ${item.sunk ? "Sunk" : "Afloat"}`;
    chip.setAttribute("aria-label", `Enemy ${item.label} (${item.size} cells): ${item.sunk ? "sunk" : "afloat"}`);

    const art = document.createElement("span");
    art.innerHTML = shipSilhouetteSvg(item.shipType, item.size, { compact: true });

    const pips = document.createElement("span");
    pips.className = "enemy-ship-pips";
    for (let i = 0; i < item.size; i++) {
      const p = document.createElement("span");
      p.className = "enemy-ship-pip";
      pips.appendChild(p);
    }

    chip.append(art, pips);
    list.appendChild(chip);
  }

  el.enemyFleetTracker.replaceChildren(label, list);
}

/** Render the prominent centered Turn Status Bar above both boards. */
function renderTurnBanner(): void {
  if (!game) {
    el.targetHint.className = "turn-banner";
    el.targetHint.replaceChildren();
    return;
  }

  let variant = "";
  let title = "";
  let subtitle = "";

  const pendingCoord = game.myShots.find((s) => s.hit === null)?.coordinate;

  if (game.phase === "myTurn") {
    variant = "you";
    title = "Your turn to fire";
    subtitle = "Select an untargeted coordinate on the Target Grid";
  } else if (game.phase === "theirTurn") {
    variant = "wait";
    if (pendingCoord) {
      title = `Awaiting confirmation at ${pendingCoord}…`;
      subtitle = "Waiting for opponent to report impact";
    } else {
      title = "Waiting for opponent…";
      subtitle = "Incoming salvo pending";
    }
  } else if (finishedPhase()) {
    variant = game.iWon ? "win" : "loss";
    const summary = computeMatchSummary({
      myShots: game.firedAt,
      theirShots: game.incoming,
      myShips: game.board?.ships ?? draftFleet,
      opponentShips: opponentFleet,
      nextTurn: game.state?.nextTurn ?? 0,
    });
    const turnsText = summary.totalTurns === 1 ? "1 turn played" : `${summary.totalTurns} turns played`;
    title = game.iWon ? `Victory — ${turnsText}` : `Defeat — ${turnsText}`;
    if (game.phase === "complete") {
      subtitle = opponentFleet.length ? "Both fleets revealed and cryptographically verified" : "Engagement complete";
    } else {
      subtitle = opponentFleet.length
        ? "Opponent fleet revealed · reveal your board to complete audit"
        : "Awaiting opponent board reveal";
    }
  }

  el.targetHint.className = variant ? `turn-banner ${variant}` : "turn-banner";
  if (!title) {
    el.targetHint.replaceChildren();
    return;
  }

  const main = document.createElement("div");
  main.className = "turn-banner-main";

  const indicator = document.createElement("span");
  indicator.className = "turn-indicator";
  indicator.setAttribute("aria-hidden", "true");
  const core = document.createElement("span");
  core.className = "turn-indicator-core";
  indicator.appendChild(core);

  const titleEl = document.createElement("span");
  titleEl.className = "turn-banner-title";
  titleEl.textContent = title;

  main.append(indicator, titleEl);

  if (subtitle) {
    const sep = document.createElement("span");
    sep.className = "turn-banner-sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "·";

    const subEl = document.createElement("span");
    subEl.className = "turn-banner-sub";
    subEl.textContent = subtitle;
    main.append(sep, subEl);
  }

  el.targetHint.replaceChildren(main);
}

const SHIELD_VERIFIED_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>';
const SHIELD_WARN_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
const SHIELD_PENDING_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><circle cx="12" cy="11.5" r="2.5"/></svg>';

/**
 * Render the post-game Reveal & Rematch panel: Anti-Cheat Verification Badge,
 * Match Stats Strip (accuracy & remaining ships for both players), and
 * Rematch / Back to Lobby actions.
 */
function renderPostGameSummary(myShips: ShipPlacement[]): void {
  const finished = finishedPhase();
  el.postgameSummary.classList.toggle("hidden", !finished);
  if (!finished || !game) return;

  const v = lastVerification;
  const oppV = v ? (game.amHost ? v.guest : v.host) : null;
  const myV = v ? (game.amHost ? v.host : v.guest) : null;

  const anyMismatch =
    !!(
      oppV &&
      (oppV.commitmentMatches === false || oppV.answersMatchBoard === false || oppV.discrepancies.length > 0)
    ) ||
    !!(myV && (myV.commitmentMatches === false || myV.answersMatchBoard === false || myV.discrepancies.length > 0));
  const oppVerified = !!(
    oppV &&
    oppV.commitmentMatches === true &&
    oppV.answersMatchBoard !== false &&
    oppV.discrepancies.length === 0
  );
  const bothVerified = !!v?.verified;

  let badgeState: "verified" | "warning" | "pending";
  let badgeIcon: string;
  let badgeTitle: string;
  let badgeSub: string;
  let badgeTooltip: string;

  if (anyMismatch) {
    const firstIssue =
      oppV?.discrepancies[0] ??
      myV?.discrepancies[0] ??
      "Revealed fleet failed SHA-256 commitment or shot-answer verification.";
    badgeState = "warning";
    badgeIcon = SHIELD_WARN_SVG;
    badgeTitle = "Verification Warning — Commitment Mismatch";
    badgeSub = firstIssue;
    badgeTooltip =
      "Cryptographic audit failed: revealed fleet or shot answers do not match the committed SHA-256 board hash.";
  } else if (bothVerified || oppVerified) {
    badgeState = "verified";
    badgeIcon = SHIELD_VERIFIED_SVG;
    badgeTitle = "Board Cryptographically Verified";
    badgeSub = bothVerified
      ? "Both revealed fleets match their original SHA-256 commitments and every shot answer checks out."
      : "Opponent's revealed fleet matches their original SHA-256 board commitment.";
    badgeTooltip = "Verified against the pre-game SHA-256 board commitment stored on the Holochain DHT.";
  } else {
    badgeState = "pending";
    badgeIcon = SHIELD_PENDING_SVG;
    badgeTitle = "Awaiting Cryptographic Reveal";
    badgeSub = "Opponent has not published their fleet & salt yet. Verification runs automatically once revealed.";
    badgeTooltip = "Waiting for reveal entry to verify against original SHA-256 commitment.";
  }

  el.verifyBadge.className = `verify-badge ${badgeState}`;
  el.verifyBadge.title = badgeTooltip;
  el.verifyBadge.dataset.status = badgeState;

  const iconWrap = document.createElement("span");
  iconWrap.className = "verify-badge-icon";
  iconWrap.innerHTML = badgeIcon;

  const copy = document.createElement("div");
  copy.className = "verify-badge-copy";

  const titleNode = document.createElement("div");
  titleNode.className = "verify-badge-title";
  titleNode.textContent = badgeTitle;

  const subNode = document.createElement("div");
  subNode.className = "verify-badge-sub";
  subNode.textContent = badgeSub;

  copy.append(titleNode, subNode);
  el.verifyBadge.replaceChildren(iconWrap, copy);

  // Match Stats Strip
  const summary = computeMatchSummary({
    myShots: game.firedAt,
    theirShots: game.incoming,
    myShips,
    opponentShips: opponentFleet,
    nextTurn: game.state?.nextTurn ?? 0,
  });

  const oppName = game.opponent ? playerName(game.opponent) : "Opponent";

  const buildStatBlock = (who: string, stat: typeof summary.me): HTMLDivElement => {
    const block = document.createElement("div");
    block.className = "stat-block";

    const label = document.createElement("span");
    label.className = "stat-who";
    label.textContent = who;

    const figures = document.createElement("span");
    figures.className = "stat-figures";

    const acc = document.createElement("span");
    acc.className = "stat-accuracy";
    acc.textContent = `${stat.accuracyPct}% accuracy`;

    const sep1 = document.createElement("span");
    sep1.className = "stat-sep";
    sep1.setAttribute("aria-hidden", "true");
    sep1.textContent = "·";

    const ratio = document.createElement("span");
    ratio.textContent = `${stat.hits} hit${stat.hits === 1 ? "" : "s"} / ${stat.shots} shot${stat.shots === 1 ? "" : "s"}`;

    const sep2 = document.createElement("span");
    sep2.className = "stat-sep";
    sep2.setAttribute("aria-hidden", "true");
    sep2.textContent = "·";

    const ships = document.createElement("span");
    ships.className = "stat-ships";
    ships.textContent = stat.shipsRemaining === null ? "Fleet unrevealed" : `${stat.shipsRemaining} of 5 ships left`;

    figures.append(acc, sep1, ratio, sep2, ships);
    block.append(label, figures);
    return block;
  };

  el.matchStats.replaceChildren(buildStatBlock("You", summary.me), buildStatBlock(oppName, summary.opponent));
}

/** Update Target Grid accessible readout and keyboard focus state. */
function syncTargetA11y(interactive: boolean): void {
  el.targetFrame.classList.toggle("kbd-focus", kbdFocused && interactive);
  el.targetKbdHint.textContent = interactive ? "Arrow keys to aim · Enter or Space to fire" : "";

  if (!game) {
    el.targetBoard.setAttribute("aria-label", "Target grid");
    return;
  }
  if (interactive && hover) {
    const coord = formatCoordinate(hover.row, hover.col);
    const val = game.firedAt.get(coord);
    const cellState =
      val === undefined ? "untargeted" : val === true ? "hit" : val === false ? "miss" : "awaiting answer";
    el.targetBoard.setAttribute("aria-label", `Target grid, ${coord}, ${cellState}`);
    if (kbdFocused) {
      el.targetSrStatus.textContent = `${coord}, ${cellState}`;
    }
  } else if (interactive) {
    el.targetBoard.setAttribute("aria-label", "Target grid, your turn, use arrow keys to aim");
  } else if (finishedPhase()) {
    el.targetBoard.setAttribute("aria-label", "Opponent's revealed fleet");
  } else {
    el.targetBoard.setAttribute("aria-label", "Target grid, waiting for your turn");
  }
}

/** Render Target Grid header inline readout (hover coordinate + hit/miss counts). */
function renderTargetMeta(shots: Map<string, boolean | null>, interactive: boolean): void {
  const stats = summarizeShots(shots);
  const parts: (HTMLElement | string)[] = [];

  if (interactive && hover) {
    const coord = document.createElement("span");
    coord.className = "coord-readout";
    coord.textContent = formatCoordinate(hover.row, hover.col);
    parts.push(coord, " · ");
  }

  parts.push(`${stats.hits} hit${stats.hits === 1 ? "" : "s"} · ${stats.misses} miss${stats.misses === 1 ? "" : "es"}`);
  el.targetMeta.replaceChildren(...parts);
}

const ACTIVITY_KEY = "battleship:activityOpen";

function activityUserPref(): boolean | null {
  try {
    const v = localStorage.getItem(ACTIVITY_KEY);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null;
  }
}

/** Open by default when previewing or in lobby; user's explicit choice wins. */
function syncActivityCollapse(): void {
  const pref = activityUserPref();
  const open = pref ?? false;
  el.activity.classList.toggle("collapsed", !open);
  el.activityToggle.setAttribute("aria-expanded", String(open));
}

const CELL_TARGET = 42; // Primary interactive surface
const CELL_FLEET = 28; // Secondary compact surface balanced with visual roster
const CELL_ENDGAME = 36; // Equal-weight side-by-side post-game reveal boards
const CELL_SETUP = 38;

function render(): void {
  const inLobby = !game;
  const inSetup = !!game && game.phase === "setup";
  const inPlay = !!game && game.phase !== "setup";

  el.lobby.classList.toggle("hidden", !inLobby);
  el.setup.classList.toggle("hidden", !inSetup);
  el.play.classList.toggle("hidden", !inPlay);

  document.body.dataset.state = game ? game.phase : "lobby";
  el.activity.classList.toggle("hidden", !inPlay);
  setBack(game ? leaveGame : undefined);

  renderHeaderContext();

  if (!game) {
    el.postgameSummary.classList.add("hidden");
    el.boards.classList.remove("endgame");
    el.verification.classList.add("hidden");
    syncActivityCollapse();
    return;
  }

  const state = game.state;
  const { text: sText, tone: sTone } = statusPill();
  if (inSetup) {
    el.setupStatus.replaceChildren(pill(sText, sTone));
  } else {
    el.setupStatus.replaceChildren();
  }

  renderOpponentLine();
  const finished = finishedPhase();
  el.playTitle.textContent = finished ? "Reveal & Verification" : "Combat Sector";

  if (inSetup) {
    const locked = game.iCommitted;
    const ships = locked ? (game.board?.ships ?? draftFleet) : draftFleet;
    const ghost = locked ? null : carriedGhost();
    el.setupBoard.classList.toggle("interactive", !locked);
    drawBoard(el.setupBoard, {
      ships,
      shots: new Map(),
      hover: locked ? null : hover,
      preview: ghost,
      previewLegal: ghost ? fits(ghost, draftFleet) : undefined,
      cell: CELL_SETUP,
    });
    const problem = validateFleet(draftFleet);
    el.shuffle.disabled = locked;
    el.commit.disabled = locked || !!carrying || problem !== null;
    const opponent = game.opponent ? playerName(game.opponent) : "your opponent";
    el.setupHint.textContent = locked
      ? `Your board is locked in. Waiting for ${opponent}.`
      : carrying
        ? `Moving ${SHIP_LABELS[carrying]}`
        : (problem ?? `You're playing ${opponent}. Lock in when you're ready.`);
  }

  const targetInteractive = game.phase === "myTurn";
  const pending =
    [...game.incoming.values()].some((v) => v === null) || [...game.firedAt.values()].some((v) => v === null);
  const p = pending ? pulsePhase() : undefined;

  const myShips = game.board?.ships ?? draftFleet;

  // Equal-weight side-by-side layout during Reveal / Complete
  el.boards.classList.toggle("endgame", finished);
  el.targetCardTitle.textContent = finished
    ? opponentFleet.length > 0
      ? "Opponent's Fleet — Revealed"
      : "Opponent's Fleet"
    : "Target Grid";

  // Your Fleet — compact in combat, equal-weight in post-game reveal
  drawBoard(el.myBoard, {
    ships: myShips,
    shots: game.incoming,
    cell: finished ? CELL_ENDGAME : CELL_FLEET,
    pulse: p,
  });
  renderFleetRoster(myShips, game.incoming);

  const sunkEnemy = confirmedSunkEnemyShips();

  // Target Grid — primary interactive surface (or Opponent's full revealed board in endgame)
  el.targetBoard.classList.toggle("interactive", targetInteractive);
  el.targetFrame.classList.toggle("your-turn", targetInteractive);
  el.targetFrame.classList.toggle("waiting", game.phase === "theirTurn");
  drawBoard(el.targetBoard, {
    ships: opponentFleet,
    sunkShips: sunkEnemy,
    ghostShips: !finished,
    shots: game.firedAt,
    hover: targetInteractive ? (aim ?? hover) : null,
    interactive: targetInteractive,
    cell: finished ? CELL_ENDGAME : CELL_TARGET,
    pulse: p,
  });

  el.fire.classList.toggle("hidden", !targetInteractive || !aim);
  if (aim) el.fire.textContent = `Fire at ${formatCoordinate(aim.row, aim.col)}`;
  renderEnemyFleetTracker(sunkEnemy);
  renderTargetMeta(game.firedAt, targetInteractive);
  renderTurnBanner();
  renderPostGameSummary(myShips);
  syncTargetA11y(targetInteractive);
  runPulse(pending);

  const canReveal =
    !!state && (state.status === "reveal" || state.status === "complete") && !game.iRevealed && !!game.board;
  el.reveal.classList.toggle("hidden", !canReveal);
  el.verify.classList.toggle("hidden", !finished);
  el.rematch.classList.toggle("hidden", !finished || !game.opponent);
  el.newGame.classList.toggle("hidden", !finished);

  renderVerification();
  syncActivityCollapse();
}

type Tone = "ok" | "warn" | "danger" | "accent" | "cyan" | undefined;

function statusPill(): { text: string; tone: Tone } {
  if (!game?.state) return { text: "loading", tone: "warn" };
  switch (game.phase) {
    case "setup":
      return game.iCommitted
        ? { text: "waiting for opponent", tone: "warn" }
        : { text: "positioning fleet", tone: "accent" };
    case "myTurn":
      return { text: "your turn", tone: "ok" };
    case "theirTurn":
      return { text: "opponent's turn", tone: "warn" };
    case "reveal":
      return game.iWon
        ? { text: "you win — reveal to finish", tone: "ok" }
        : { text: "opponent won — reveal to finish", tone: "danger" };
    case "complete":
      return game.iWon ? { text: "you win", tone: "ok" } : { text: "opponent won", tone: "danger" };
    default:
      return { text: "", tone: undefined };
  }
}

/** Header left-zone: clean inline text role context. */
function renderHeaderContext(): void {
  if (!game) {
    el.rolePills.textContent = "Lobby";
  } else if (game.state) {
    el.rolePills.textContent = game.amHost ? "Host" : "Guest";
  } else {
    el.rolePills.textContent = "Loading";
  }
}

/** The "vs Opponent" line beside the play sector title. */
function renderOpponentLine(): void {
  if (!game || !game.state) {
    el.opponentLine.replaceChildren();
    return;
  }
  const opp = game.opponent;
  const parts: (HTMLElement | string)[] = ["vs"];
  if (opp) {
    parts.push(agentBadge(opp, { size: 18, name: playerName(opp) }));
  }
  el.opponentLine.replaceChildren(...parts);
}

function flagRow(label: string, value: boolean | null): HTMLLIElement {
  const li = document.createElement("li");
  const v = document.createElement("span");
  if (value === null) {
    v.className = "muted";
    v.textContent = "not yet revealed";
  } else {
    v.className = value ? "ok" : "error";
    v.textContent = value ? "verified" : "mismatch";
  }
  li.append(`${label}: `, v);
  return li;
}

function renderVerification(): void {
  const v = lastVerification;
  el.verification.classList.toggle("hidden", !v);
  if (!v || !game) return;

  const hasMismatch =
    v.host.commitmentMatches === false ||
    v.host.answersMatchBoard === false ||
    v.host.discrepancies.length > 0 ||
    v.guest.commitmentMatches === false ||
    v.guest.answersMatchBoard === false ||
    v.guest.discrepancies.length > 0;

  const headline = document.createElement("div");
  headline.className = v.verified ? "ok" : hasMismatch ? "error" : "muted";
  headline.style.fontWeight = "600";
  headline.textContent = v.verified
    ? "Verified — both boards open to their SHA-256 commitments and every answer checks out."
    : hasMismatch
      ? "Verification warning — commitment or answer mismatch detected below."
      : "Partial audit — revealed board verified; awaiting remaining reveal to complete both sides.";

  const makeCard = (label: string, pv: GameVerification["host"]): HTMLElement => {
    const card = document.createElement("div");
    card.className = "verify-card";
    const h = document.createElement("h4");
    h.append(`${label} `);
    const isSelf = sameAgent(pv.agent, client.myPubKey);
    h.appendChild(
      agentBadge(pv.agent, {
        self: isSelf,
        size: 16,
        name: playerName(pv.agent),
      }),
    );
    const ul = document.createElement("ul");
    ul.append(
      flagRow("Commitment opens", pv.commitmentMatches),
      flagRow("Answers match revealed board", pv.answersMatchBoard),
    );
    for (const d of pv.discrepancies) {
      const li = document.createElement("li");
      li.className = "bad";
      li.textContent = d;
      ul.appendChild(li);
    }
    card.append(h, ul);
    return card;
  };

  const grid = document.createElement("div");
  grid.className = "verify-grid";
  grid.append(makeCard("Host", v.host), makeCard("Guest", v.guest));

  el.verification.replaceChildren(headline, grid);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Re-read the game from the DHT, answer anything owed to the opponent, and
 * redraw. Every action funnels through here rather than patching state
 * locally, so the screen always reflects what the network actually holds.
 */
async function refresh(): Promise<void> {
  if (!game || refreshing) return;
  refreshing = true;
  try {
    game.state = await client.watchGameState(game.gameHash);

    // Answer any shot fired at us, honestly, from the local board.
    const pending = game.unansweredIncoming();
    if (pending && game.board) {
      await client.answerShotWithBoard(pending.shotHash, game.board.ships);
      game.state = await client.watchGameState(game.gameHash);
      const answered = game.theirShots.find((s) => s.coordinate === pending.coordinate);
      const turnNum = (answered?.turn ?? pending.turn) + 1;
      const key = `shot:opp:${pending.coordinate}`;
      if (answered?.hit === true) {
        const sunkMine = findSunkShipAt(game.board.ships, game.incoming, pending.coordinate);
        if (sunkMine) {
          playSunk();
          log(`Opponent fired at ${pending.coordinate} — HIT! Your ${SHIP_LABELS[sunkMine.shipType]} sunk`, "sunk", {
            turn: turnNum,
            key,
          });
        } else {
          playHit();
          log(`Opponent fired at ${pending.coordinate} — HIT!`, "hit", {
            turn: turnNum,
            key,
          });
        }
      } else if (answered?.hit === false) {
        playMiss();
        log(`Opponent fired at ${pending.coordinate} — MISS`, "miss", {
          turn: turnNum,
          key,
        });
      } else {
        log(`Answered incoming shot at ${pending.coordinate}`, "incoming", {
          turn: turnNum,
          key,
        });
      }
    }

    // Once boards are open, fetch the opponent's fleet so it can be drawn,
    // and run the audit. Before the reveal there is nothing to fetch.
    if (game.state.status === "reveal" || game.state.status === "complete") {
      const opponent = game.opponent;
      if (opponent && opponentFleet.length === 0) {
        const reveals = await client.getReveals(game.gameHash);
        const theirs = reveals.find((r) => sameAgent(r.agent, opponent));
        if (theirs) {
          opponentFleet = theirs.ships;
          if (theirs.commitmentMatches) {
            log("Opponent's revealed board matches their SHA-256 commitment", "system");
          } else {
            log("Opponent's revealed board does NOT match their commitment", "sunk");
            toast("Opponent's board does not match their commitment", "error");
          }
        }
      }
      lastVerification = await client.verifyGame(game.gameHash);
    }
  } catch (e) {
    // Eventual consistency: a read can briefly 404 before gossip catches up.
    log(`Re-read pending: ${cleanError(e)}`, "system");
  } finally {
    const nextPhase = game ? game.phase : null;
    if (!suppressTurnAudio && nextPhase === "myTurn" && lastPhase !== "myTurn" && lastPhase !== null) {
      playTurnStart();
    }
    lastPhase = nextPhase;
    suppressTurnAudio = false;
    refreshing = false;
    render();
  }
}

/** Finds this player's own fleet: on this device, or in the encrypted copy kept with the commitment. */
async function findBoard(gameHash: ActionHash): Promise<SecretBoard | null> {
  const local = loadBoard(gameHash);
  if (local) return local;
  const backup = await client.openBackup(gameHash);
  if (backup) saveBoard(gameHash, backup);
  return backup;
}

function resetView(): void {
  hover = null;
  aim = null;
  drag = null;
  carrying = null;
  kbdFocused = false;
  pointerOnTarget = false;
  lastFiredCoordinate = null;
  lastPhase = null;
  suppressTurnAudio = true;
  opponentFleet = [];
  lastVerification = null;
  logEntries = [];
  renderLog();
  el.verification.classList.add("hidden");
}

async function enterGame(gameHash: ActionHash): Promise<void> {
  // Let a refresh of the previous game finish, so it can't draw over this one
  while (refreshing) await new Promise((done) => setTimeout(done, 50));
  resetView();
  game = new LocalGame(gameHash, client.myPubKey);
  draftFleet = randomFleet();
  try {
    game.board = await findBoard(gameHash);
  } catch (e) {
    toast(cleanError(e), "error");
  }
  if (game.board) draftFleet = game.board.ships;
  window.scrollTo(0, 0);
  await refresh();
}

function leaveGame(): void {
  game = null;
  resetView();
  render();
  void refreshLobby();
}

/** Create a game invite for `guest` and open it. */
async function inviteAgent(guest: AgentPubKey): Promise<void> {
  try {
    await enterGame(await client.createGameInvite(guest));
  } catch (e) {
    toast(cleanError(e), "error");
  }
}

el.rematch.addEventListener("click", () => {
  if (game?.opponent) void inviteAgent(game.opponent);
});
for (const button of [el.newGame, el.toLobby, el.setupToLobby]) button.addEventListener("click", leaveGame);

el.shuffle.addEventListener("click", shuffleDraft);
el.setupBoard.addEventListener("pointerdown", (event) => {
  if (!game || game.iCommitted || drag) return;
  const cell = cellAt(el.setupBoard, event);
  if (!cell || !pickUpAt(cell.row, cell.col)) return;
  el.setupBoard.setPointerCapture(event.pointerId);
  render();
});
el.setupBoard.addEventListener("pointermove", (event) => {
  const cell = drag && cellAt(el.setupBoard, event);
  if (!cell) return;
  dragTo(cell.row, cell.col);
  render();
});
for (const type of ["pointerup", "pointercancel"] as const) {
  el.setupBoard.addEventListener(type, () => {
    letGo();
    render();
  });
}

el.commit.addEventListener("click", async () => {
  if (!game || game.iCommitted || carrying) return;
  const problem = validateFleet(draftFleet);
  if (problem) {
    el.setupHint.textContent = problem;
    return;
  }
  try {
    const salt = randomSalt();
    const boardHash = await computeBoardHash(draftFleet, salt);
    const board = { ships: draftFleet, salt };
    // Saved first: a published commitment is worthless without the board it seals
    saveBoard(game.gameHash, board);
    await client.commitBoard(game.gameHash, boardHash, board);
    game.board = board;
    el.setupHint.textContent = "";
    log("Board commitment locked — publishing SHA-256 digest", "system");
    toast("Board locked in", "success");
    await refresh();
  } catch (e) {
    el.setupHint.textContent = cleanError(e);
    toast(cleanError(e), "error");
  }
});

el.reveal.addEventListener("click", async () => {
  if (!game?.board) return;
  try {
    await client.revealBoard(game.gameHash, game.board.ships, game.board.salt);
    log("Your board revealed — publishing fleet and salt for audit", "system");
    toast("Board revealed", "success");
    await refresh();
  } catch (e) {
    log(`Reveal failed: ${cleanError(e)}`, "system");
    toast(cleanError(e), "error");
  }
});

el.verify.addEventListener("click", async () => {
  if (!game) return;
  try {
    lastVerification = await client.verifyGame(game.gameHash);
    const ok = lastVerification.verified;
    log(ok ? "Cryptographic verification passed" : "Verification failed — see report", "system");
    toast(ok ? "Game verified fair" : "Verification failed — see report", ok ? "success" : "error");
    render();
  } catch (e) {
    log(`Verify failed: ${cleanError(e)}`, "system");
    toast(cleanError(e), "error");
  }
});

async function fireAtCell(row: number, col: number): Promise<void> {
  if (!game || !game.canFireAt(row, col)) return;

  const coordinate = formatCoordinate(row, col);
  const shotTurn = (game.state?.nextTurn ?? 0) + 1;
  lastFiredCoordinate = coordinate;
  aim = null;
  try {
    await client.fireShot(game.gameHash, coordinate);
    log(`You fired at ${coordinate} — awaiting answer`, "fire", {
      turn: shotTurn,
      key: `shot:self:${coordinate}`,
    });
    await refresh();
  } catch (e) {
    log(`Shot rejected at ${coordinate}: ${cleanError(e)}`, "system");
    toast(cleanError(e), "error");
  }
}

el.targetBoard.addEventListener("mousemove", (event) => {
  pointerOnTarget = true;
  const cell = cellAt(el.targetBoard, event);
  const next = cell ?? (kbdFocused ? hover : null);
  const changed = next?.row !== hover?.row || next?.col !== hover?.col;
  hover = next;
  if (changed) render();
});

el.targetBoard.addEventListener("mouseleave", () => {
  pointerOnTarget = false;
  if (!kbdFocused) {
    hover = null;
    render();
  }
});

el.targetBoard.addEventListener("focus", () => {
  kbdFocused = true;
  if (game?.phase === "myTurn" && !hover) {
    hover = { row: 0, col: 0 };
  }
  render();
});

el.targetBoard.addEventListener("blur", () => {
  kbdFocused = false;
  if (!pointerOnTarget) {
    hover = null;
  }
  render();
});

el.targetBoard.addEventListener("keydown", (event) => {
  if (!game || game.phase !== "myTurn") return;

  const stepped = stepGridCoord(hover, event.key, GRID_SIZE);
  if (stepped) {
    event.preventDefault();
    kbdFocused = true;
    hover = stepped;
    render();
    return;
  }

  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    if (!hover) {
      hover = { row: 0, col: 0 };
      render();
      return;
    }
    void fireAtCell(hover.row, hover.col);
  }
});

let lastPointer = "mouse";
el.targetBoard.addEventListener("pointerdown", (event) => (lastPointer = event.pointerType));

el.targetBoard.addEventListener("click", (event) => {
  if (!game) return;
  const cell = cellAt(el.targetBoard, event);
  if (!cell) return;
  // Cells are small under a finger and a shot can't be taken back, so touch aims first
  if (lastPointer !== "mouse" && !(aim?.row === cell.row && aim.col === cell.col)) {
    if (game.canFireAt(cell.row, cell.col)) aim = cell;
    render();
    return;
  }
  hover = cell;
  void fireAtCell(cell.row, cell.col);
});
el.fire.addEventListener("click", () => {
  if (aim) void fireAtCell(aim.row, aim.col);
});

// ---------------------------------------------------------------------------
// Changes noticed while re-reading the game
// ---------------------------------------------------------------------------

function onSignal(signal: BattleshipSignal): void {
  switch (signal.type) {
    case "shotFired": {
      const incomingTurn = (game?.state?.nextTurn ?? 0) + 1;
      log(`Opponent fired at ${signal.coordinate} — incoming…`, "incoming", {
        turn: incomingTurn,
        key: `shot:opp:${signal.coordinate}`,
      });
      break;
    }
    case "shotResultReceived": {
      const coord = lastFiredCoordinate;
      const key = coord ? `shot:self:${coord}` : undefined;
      if (coord) {
        if (signal.hit) playHit();
        else playMiss();
        log(`You fired at ${coord} — ${signal.hit ? "HIT!" : "MISS"}`, signal.hit ? "hit" : "miss", { key });
        toast(signal.hit ? `Hit at ${coord}!` : `Miss at ${coord}`, signal.hit ? "success" : "info");
      } else {
        if (signal.hit) playHit();
        else playMiss();
        log(`Your shot was a ${signal.hit ? "HIT!" : "MISS"}`, signal.hit ? "hit" : "miss");
        toast(signal.hit ? "Hit!" : "Miss", signal.hit ? "success" : "info");
      }
      lastFiredCoordinate = null;
      break;
    }
    case "gameOver": {
      const won = sameAgent(signal.winner, client.myPubKey);
      log(won ? "Engagement over — victory confirmed" : "Engagement over — fleet lost", "sunk");
      toast(won ? "Game over — you win" : "Game over — opponent wins", won ? "success" : "info");
      break;
    }
    case "boardRevealed":
      log(`${playerName(signal.revealer)} revealed their fleet`, "system");
      break;
  }
}

// ---------------------------------------------------------------------------
// Lobby
// ---------------------------------------------------------------------------

type Listed = { hash: ActionHash; state: GameState };
let listed: Listed[] = [];
/** Finished games never change, so they're only read once. */
const settled = new Map<string, Listed>();

function empty(text: string): HTMLElement {
  return Object.assign(document.createElement("div"), { className: "empty", textContent: text });
}

function button(label: string, className: string, run: () => void): HTMLButtonElement {
  const node = Object.assign(document.createElement("button"), { type: "button", className, textContent: label });
  node.addEventListener("click", run);
  return node;
}

/** What a game is waiting for, and whether that's this player. */
function describe({ hash, state }: Listed): { text: string; mine: boolean; tone?: Tone } {
  const view = new LocalGame(hash, client.myPubKey);
  view.state = state;
  const opponent = playerName(view.opponent!);
  switch (view.phase) {
    case "setup":
      if (view.iCommitted) return { text: `Waiting for ${opponent}`, mine: false };
      return { text: view.amHost ? "Place your ships" : `${opponent} challenged you`, mine: true, tone: "accent" };
    case "myTurn":
      return { text: "Your turn", mine: true, tone: "ok" };
    case "theirTurn":
      return { text: `Waiting for ${opponent}`, mine: false };
    default:
      return { text: view.iWon ? "You won" : "You lost", mine: !view.iRevealed, tone: view.iWon ? "ok" : "danger" };
  }
}

function renderLobby(): void {
  const row = (item: Listed) => {
    const opponent = sameAgent(item.state.host, client.myPubKey) ? item.state.guest : item.state.host;
    const { text, mine, tone } = describe(item);
    const node = document.createElement("div");
    node.className = "history-row";
    const left = document.createElement("div");
    left.className = "history-row-left";
    left.append(agentBadge(opponent, { size: 18, name: playerName(opponent) }), pill(text, tone));
    const right = document.createElement("div");
    right.className = "history-row-right";
    const when = Object.assign(document.createElement("span"), { className: "faint small" });
    when.textContent = relativeTime(item.state.createdAt / 1000);
    right.append(
      when,
      button(mine ? "Play" : "Open", mine ? "primary tiny" : "secondary tiny", () => void enterGame(item.hash)),
    );
    node.append(left, right);
    return node;
  };
  const finished = (item: Listed) => item.state.status === "reveal" || item.state.status === "complete";
  const active = listed.filter((item) => !finished(item));
  const done = listed.filter(finished);
  el.gamesList.replaceChildren(
    ...(active.length ? active.map(row) : [empty(done.length ? "Nothing in progress. Challenge someone below." : "No games yet. Challenge someone below.")]),
  );
  el.finishedPanel.classList.toggle("hidden", done.length === 0);
  el.finishedList.replaceChildren(...done.map(row));

  const others = me.members.filter((agent) => agent !== encodeHashToBase64(client.myPubKey));
  el.playersList.replaceChildren(
    ...(others.length
      ? others.map((agent) => {
          const key = client.key(agent);
          const node = document.createElement("div");
          node.className = "history-row";
          node.append(
            agentBadge(key, { size: 18, name: playerName(key) }),
            button("Challenge", "secondary tiny", () => void inviteAgent(key)),
          );
          return node;
        })
      : [empty("Nobody else has joined yet. When someone does, they'll appear here.")]),
  );
}

let refreshingLobby = false;
/** Re-reads every game, answering any shots along the way so nobody waits longer than they need to. */
async function refreshLobby(): Promise<void> {
  if (refreshingLobby) return;
  refreshingLobby = true;
  try {
    const next: Listed[] = [];
    for (const hash of await client.getMyGames()) {
      const id = encodeHashToBase64(hash);
      const known = settled.get(id);
      if (known) {
        next.push(known);
        continue;
      }
      try {
        const item = { hash, state: await client.getGameState(hash) };
        // The open game answers for itself, with its own log and sounds
        if (!game || !sameAgent(game.gameHash, hash)) await answerQuietly(item);
        if (item.state.status === "complete") settled.set(id, item);
        next.push(item);
      } catch {
        // Still arriving from the network; the next pass tries again
        const before = listed.find((old) => encodeHashToBase64(old.hash) === id);
        if (before) next.push(before);
      }
    }
    listed = next.sort((a, b) => b.state.createdAt - a.state.createdAt);
    if (!game) renderLobby();
  } finally {
    refreshingLobby = false;
  }
}

async function answerQuietly(item: Listed): Promise<void> {
  const view = new LocalGame(item.hash, client.myPubKey);
  view.state = item.state;
  const shot = view.unansweredIncoming();
  const board = shot && (await findBoard(item.hash));
  if (!shot || !board) return;
  await client.answerShotWithBoard(shot.shotHash, board.ships);
  item.state = await client.getGameState(item.hash);
}

const SOUND_ON_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
const SOUND_MUTED_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>';

function syncSoundButton(): void {
  const muted = isMuted();
  el.soundToggle.innerHTML = muted ? SOUND_MUTED_SVG : SOUND_ON_SVG;
  el.soundToggle.classList.toggle("muted", muted);
  el.soundToggle.setAttribute("aria-pressed", String(muted));
  const label = muted ? "Unmute sound effects" : "Mute sound effects";
  el.soundToggle.setAttribute("aria-label", label);
  el.soundToggle.title = label;
}

function syncThemeGlyph(): void {
  const dark = getTheme() === "dark";
  el.themeToggle.textContent = dark ? "☀" : "☾";
  el.themeToggle.title = dark ? "Switch to light theme" : "Switch to dark theme";
  el.themeToggle.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
}

// ---------------------------------------------------------------------------
// Starting and refreshing, called by main.ts
// ---------------------------------------------------------------------------

/** How many refreshes of the open game go by between looks at the others. */
const OTHERS_EVERY = 5;
let passes = 0;

export async function refreshAll(): Promise<void> {
  if (game) await refresh();
  if (!game || ++passes % OTHERS_EVERY === 0) await refreshLobby();
}

export function setOnline(online: boolean): void {
  el.peer.classList.toggle("syncing", !online);
  el.peerText.textContent = online ? "Connected" : "Connecting…";
  el.liveDot.classList.toggle("online", online);
}

export function start(live: BattleshipClient, openSettings: () => void): void {
  client = live;
  client.onSignal(onSignal);

  syncSoundButton();
  el.soundToggle.addEventListener("click", () => {
    toggleMute();
    syncSoundButton();
  });
  syncThemeGlyph();
  el.themeToggle.addEventListener("click", () => {
    toggleTheme();
    syncThemeGlyph();
    render(); // boards re-read the theme tokens immediately
  });
  el.activityToggle.addEventListener("click", () => {
    const open = el.activity.classList.contains("collapsed");
    try {
      localStorage.setItem(ACTIVITY_KEY, open ? "1" : "0");
    } catch {
      /* ignore */
    }
    syncActivityCollapse();
  });
  $<HTMLButtonElement>("account").addEventListener("click", openSettings);
}

/** Draws whatever is current, for when the game comes back into view. */
export function show(): void {
  render();
  if (!game) renderLobby();
}
