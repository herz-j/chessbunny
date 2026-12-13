import { Chessground } from "chessground";
import type { Api } from "chessground/api";
import type { Key } from "chessground/types";
import type { DrawShape } from "chessground/draw";
import { Chess, type Square } from "chess.js";
import { marked } from "marked";
import "chessground/assets/chessground.base.css";
import "chessground/assets/chessground.brown.css";
import "chessground/assets/chessground.cburnett.css";
import type { GameAnalysis, MoveAnalysis, PositionLine, SideSummary } from "../src/core/analysis.ts";
import type { Game } from "../src/core/games.ts";
import type { Score } from "../src/core/engine.ts";
import type { PublicConfig as Config } from "../src/core/config.ts";
import type { BatchProgress, Report, ReportFilter, ReportListItem } from "../src/core/reports.ts";
import type { Example } from "../src/core/patterns.ts";
import type { Study, StudyListItem } from "../src/core/studies.ts";

// ---------------- types & state ----------------

type Color = "white" | "black";
type ListItem = Omit<Game, "pgn"> & { userColor: Color | null; summary: { white: SideSummary; black: SideSummary } | null };
interface Ply {
  san: string;
  uci: string;
  from: string;
  to: string;
  fen: string; // after
}
interface ChatMsg {
  role: "user" | "assistant" | "divider";
  text: string;
  tools: string[];
  error?: string;
  pending?: boolean;
}

const state = {
  config: null as Config | null,
  games: [] as ListItem[],
  filter: "all",
  game: null as Game | null,
  userColor: null as Color | null,
  analysis: null as GameAnalysis | null,
  analysing: null as { done: number; total: number } | null,
  startFen: new Chess().fen(),
  plies: [] as Ply[],
  ply: 0,
  variation: null as { fromPly: number; moves: Ply[]; idx: number } | null,
  orientation: "white" as Color,
  live: null as { fen: string; lines: PositionLine[] } | null,
  /** Coach chats by key (game id, or "report:<id>"), loaded from the server (data/chats) when opened. */
  chats: new Map<string, ChatMsg[]>(),
  chatBusy: false,
  /** What the page shows: one game on the board, a multi-game pattern report, or a free analysis board. */
  mode: "game" as Mode,
  reports: [] as ReportListItem[],
  report: null as (Report & { title: string }) | null,
  /** A report being built (games being analysed). */
  reportJob: null as { filter: ReportFilter; progress: BatchProgress | null; error?: string } | null,
  /** Set when a game was opened from a report, for the "back to report" link. */
  returnToReport: null as string | null,
  studies: [] as StudyListItem[],
  /** The analysis board on screen (mode "study"); its main line is state.plies. */
  study: null as Study | null,
  /** Setting up a position for a new board (mode "study", no study yet). */
  editor: null as Editor | null,
};

type Mode = "game" | "report" | "study";
type PieceRole = "king" | "queen" | "rook" | "bishop" | "knight" | "pawn";
interface Editor {
  board: string; // FEN piece placement
  turn: "w" | "b";
  castling: { K: boolean; Q: boolean; k: boolean; q: boolean };
  /** Clicking a square places this piece, or deletes with "delete"; null = drag pieces around. */
  tool: { role: PieceRole; color: Color } | "delete" | null;
  title: string;
  notes: string;
  orientation: Color | null;
  error: string | null;
}

/** Chat key of what is on screen. */
function chatKey(): string | null {
  if (state.mode === "report") return state.report ? `report:${state.report.id}` : null;
  if (state.mode === "study") return state.study ? `study:${state.study.id}` : null;
  return state.game?.id ?? null;
}

function chatUrl(key: string): string {
  if (key.startsWith("study:")) return `/api/studies/${encodeURIComponent(key.slice(6))}/chat`;
  return key.startsWith("report:") ? `/api/reports/${encodeURIComponent(key.slice(7))}/chat` : `/api/games/${encodeURIComponent(key)}/chat`;
}

// ---------------- helpers ----------------

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, any> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) (e as any)[k.toLowerCase()] = v;
    else if (k === "class") e.className = v;
    else e.setAttribute(k, String(v));
  }
  for (const c of children) if (c != null && c !== false) e.append(c);
  return e;
}

async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

function status(msg: string) {
  $("#status").textContent = msg;
}

function winPct(s: Score): number {
  if (s.mate !== undefined) {
    const side = s.mate === 0 ? (s.winner === "w" ? 1 : s.winner === "b" ? -1 : 0) : Math.sign(s.mate);
    return 50 + 50 * side;
  }
  const cp = Math.max(-1000, Math.min(1000, s.cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function fmtScore(s: Score): string {
  if (s.mate !== undefined) return s.mate === 0 ? "#" : `#${s.mate}`;
  const v = s.cp / 100;
  return (v > 0 ? "+" : "") + v.toFixed(Math.abs(v) >= 10 ? 0 : 1);
}

const GLYPH: Record<string, string> = { inaccuracy: "?!", mistake: "?", blunder: "??" };
const LABEL: Record<string, string> = {
  best: "Best move",
  excellent: "Excellent",
  good: "Good",
  inaccuracy: "Inaccuracy",
  mistake: "Mistake",
  blunder: "Blunder",
  forced: "Only move",
};

/** "12. Nf3" / "12... Nf6" for the main-line move at `ply`. */
function moveLabel(ply: number, san: string) {
  return labelFrom(ply === 1 ? state.startFen : state.plies[ply - 2]!.fen, san);
}

/** Move label from the position the move is played in (works for side lines past the main line too). */
function labelFrom(fenBefore: string, san: string) {
  const [, turn, , , , num] = fenBefore.split(" ");
  return `${num}${turn === "w" ? "." : "..."} ${san}`;
}

function parsePgn(pgn: string) {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const hist = chess.history({ verbose: true });
  state.startFen = hist[0]?.before ?? chess.fen();
  state.plies = hist.map((m) => ({ san: m.san, uci: m.lan, from: m.from, to: m.to, fen: m.after }));
}

/** Play SAN moves from a FEN, returning plies (stops at the first illegal move). */
function playLine(fen: string, sans: string[]): Ply[] {
  const chess = new Chess(fen);
  const out: Ply[] = [];
  for (const s of sans) {
    try {
      const m = chess.move(s);
      out.push({ san: m.san, uci: m.lan, from: m.from, to: m.to, fen: m.after });
    } catch {
      break;
    }
  }
  return out;
}

// ---------------- current position ----------------

function currentFen(): string {
  const v = state.variation;
  if (v && v.idx > 0) return v.moves[v.idx - 1]!.fen;
  if (v) return v.fromPly === 0 ? state.startFen : state.plies[v.fromPly - 1]!.fen;
  return state.ply === 0 ? state.startFen : state.plies[state.ply - 1]!.fen;
}

function currentLastMove(): [Key, Key] | undefined {
  const v = state.variation;
  const p = v && v.idx > 0 ? v.moves[v.idx - 1] : v ? state.plies[v.fromPly - 1] : state.plies[state.ply - 1];
  return p ? [p.from as Key, p.to as Key] : undefined;
}

/** The stored (game-analysis) eval for the current game position, if any. */
function storedScore(): Score | null {
  const a = state.analysis;
  if (!a || state.variation) return null;
  if (state.ply === 0) return a.moves[0]?.evalBefore ?? null;
  return a.moves[state.ply - 1]?.evalAfter ?? null;
}

// Analysis boards have no stored review, so the engine always runs there.
const liveWanted = () => !state.editor && (!!state.variation || state.mode === "study" || ($("#opt-live") as HTMLInputElement).checked);

// ---------------- board ----------------

let cg: Api;
let lastBoardFen: string | null = null;

function legalDests(fen: string): Map<Key, Key[]> {
  const chess = new Chess(fen);
  const dests = new Map<Key, Key[]>();
  for (const m of chess.moves({ verbose: true })) {
    const list = dests.get(m.from as Key) ?? [];
    list.push(m.to as Key);
    dests.set(m.from as Key, list);
  }
  return dests;
}

function onUserMove(orig: Key, dest: Key) {
  if (state.editor) return; // free placement: handled by the board's change event
  const fen = currentFen();
  const chess = new Chess(fen);
  const piece = chess.get(orig as Square);
  const promo = piece?.type === "p" && (dest[1] === "8" || dest[1] === "1") ? "q" : undefined;
  let m;
  try {
    m = chess.move({ from: orig, to: dest, promotion: promo });
  } catch {
    renderBoard();
    return;
  }
  const ply: Ply = { san: m.san, uci: m.lan, from: m.from, to: m.to, fen: m.after };
  const v = state.variation;
  if (!v && state.plies[state.ply]?.uci === ply.uci) {
    state.ply++; // played the game move: just step forward
  } else if (!v && state.study && state.ply === state.plies.length) {
    // At the end of an analysis board's main line: the move extends it.
    state.plies.push(ply);
    state.ply++;
    saveStudyMoves();
  } else if (v) {
    if (v.moves[v.idx]?.uci === ply.uci) v.idx++;
    else {
      v.moves = [...v.moves.slice(0, v.idx), ply];
      v.idx = v.moves.length;
    }
  } else {
    state.variation = { fromPly: state.ply, moves: [ply], idx: 1 };
  }
  update();
}

function renderBoard() {
  if (state.editor) return renderEditorBoard();
  const fen = currentFen();
  const chess = new Chess(fen);
  const turn: Color = chess.turn() === "w" ? "white" : "black";
  const shapes: DrawShape[] = [];
  if (($("#opt-arrows") as HTMLInputElement).checked) {
    // On a reviewed game's main line, show the engine's choice for the move that led here,
    // so it can be compared with the move actually played (highlighted as the last move).
    // Elsewhere (variations, analysis boards, start position) show the live engine's best next move.
    const reviewed = !!state.analysis && !state.variation;
    const liveTop = state.live?.fen === fen ? state.live.lines[0] : undefined;
    const bestUci = reviewed && state.ply > 0 ? state.analysis!.moves[state.ply - 1]?.best?.uci : liveTop?.uci[0];
    if (bestUci) shapes.push({ orig: bestUci.slice(0, 2) as Key, dest: bestUci.slice(2, 4) as Key, brush: "green" });
  }
  // Animate single steps only; jumps (opening a game, clicking a far-away move) render instantly.
  const board = (f: string) => f.split(" ")[0];
  const oneMove = (a: string, b: string) => new Chess(a).moves({ verbose: true }).some((m) => board(m.after) === board(b));
  const prev = lastBoardFen;
  lastBoardFen = fen;
  const step = !!prev && (prev === fen || oneMove(prev, fen) || oneMove(fen, prev));
  cg.set({ animation: { enabled: step } });
  cg.set({
    fen,
    orientation: state.orientation,
    turnColor: turn,
    lastMove: currentLastMove(),
    check: chess.inCheck() ? turn : false,
    movable: { free: false, color: turn, dests: legalDests(fen), showDests: true },
    draggable: { enabled: true, deleteOnDropOff: false },
    drawable: { autoShapes: shapes },
  });
}

function renderEvalBar() {
  const fen = currentFen();
  const live = state.live?.fen === fen ? state.live.lines[0]?.score : undefined;
  const chess = new Chess(fen);
  let score: Score | null = live ?? storedScore();
  if (!score && chess.isCheckmate()) score = { mate: 0, winner: chess.turn() === "w" ? "b" : "w" };
  if (!score && chess.isGameOver()) score = { cp: 0 };
  const bar = $("#eval-bar");
  bar.classList.toggle("flipped", state.orientation === "black");
  const pct = score ? winPct(score) : 50;
  // The white fill is anchored at White's side (bottom, or top when flipped); its size is White's share.
  ($("#eval-fill") as HTMLElement).style.height = `${pct}%`;
  const t = $("#eval-text");
  t.textContent = score ? fmtScore(score) : "";
  const whiteAhead = pct >= 50;
  // Put the number on the side that is ahead, inside its colour.
  const atBottom = whiteAhead === (state.orientation === "white");
  t.classList.toggle("top", !atBottom);
  t.style.color = whiteAhead ? "#333" : "#ddd";
}

// ---------------- live engine ----------------

let liveReq = 0;
let liveTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleLive() {
  clearTimeout(liveTimer);
  if (!liveWanted()) {
    state.live = null;
    renderEngineLines();
    return;
  }
  const fen = currentFen();
  if (state.live?.fen === fen) return;
  liveTimer = setTimeout(async () => {
    const req = ++liveReq;
    $("#engine-lines").replaceChildren(el("div", { class: "muted small" }, "Stockfish thinking…"));
    try {
      const r = await api<{ fen: string; lines: PositionLine[] }>("/api/eval", { method: "POST", body: JSON.stringify({ fen, multipv: 3, depth: 18 }) });
      if (req !== liveReq) return;
      state.live = r;
      renderBoard();
      renderEvalBar();
      renderEngineLines();
    } catch (e) {
      if (req === liveReq) $("#engine-lines").replaceChildren(el("div", { class: "c-blunder small" }, String((e as Error).message)));
    }
  }, 120);
}

function renderEngineLines() {
  const box = $("#engine-lines");
  const fen = currentFen();
  if (!state.live || state.live.fen !== fen) {
    if (!liveWanted()) box.replaceChildren();
    return;
  }
  if (!state.live.lines.length) {
    box.replaceChildren(el("div", { class: "muted small" }, "Game over."));
    return;
  }
  box.replaceChildren(
    ...state.live.lines.map((l) =>
      el(
        "div",
        { class: "line", title: "Click to play this line on the board", onClick: () => startVariationLine(fen, l.san) },
        el("span", { class: "score" }, l.scoreText),
        el("span", { class: "muted small" }, `d${l.depth}`),
        el("span", {}, l.san.join(" ")),
      ),
    ),
  );
}

/** Enter (or extend) a variation from the current position with a list of SAN moves, showing the first one. */
function startVariationLine(fromFen: string, sans: string[]) {
  const line = playLine(fromFen, sans);
  if (!line.length) return;
  const v = state.variation;
  if (v) {
    v.moves = [...v.moves.slice(0, v.idx), ...line];
    v.idx++;
  } else {
    state.variation = { fromPly: state.ply, moves: line, idx: 1 };
  }
  update();
}

/** Show an alternative to the game move at `ply` (i.e. from the position before it). */
function showAlternative(ply: number, sans: string[]) {
  const fromPly = ply - 1;
  const fen = fromPly === 0 ? state.startFen : state.plies[fromPly - 1]!.fen;
  const line = playLine(fen, sans);
  if (!line.length) return;
  state.variation = { fromPly, moves: line, idx: 1 };
  update();
}

function renderVariationBar() {
  const bar = $("#variation-bar");
  const v = state.variation;
  bar.hidden = !v;
  if (!v) return;
  const base = v.fromPly === 0 ? "start" : moveLabel(v.fromPly, state.plies[v.fromPly - 1]!.san);
  const parts: (Node | string)[] = [el("span", { class: "muted small" }, `Variation after ${base}:`)];
  const baseFen = v.fromPly === 0 ? state.startFen : state.plies[v.fromPly - 1]!.fen;
  v.moves.forEach((m, i) => {
    const before = i === 0 ? baseFen : v.moves[i - 1]!.fen;
    const prefix = i === 0 || before.split(" ")[1] === "w" ? labelFrom(before, "").trim() + " " : "";
    parts.push(el("span", { class: "vmove" + (i + 1 === v.idx ? " current" : ""), onClick: () => ((v.idx = i + 1), update()) }, prefix + m.san));
  });
  parts.push(
    el("span", { class: "spacer" }),
    state.study ? el("button", { class: "small", onClick: promoteVariation, title: "Replace the main line from here with this side line" }, "Make main line") : "",
    el("button", { class: "small", onClick: exitVariation }, state.study ? "Back to main line" : "Back to game"),
  );
  bar.replaceChildren(...parts);
}

/** Analysis boards: the side line (up to the shown move) becomes the main line. */
function promoteVariation() {
  const v = state.variation;
  if (!v || !state.study) return;
  state.plies = [...state.plies.slice(0, v.fromPly), ...v.moves];
  state.ply = v.fromPly + v.idx;
  state.variation = null;
  saveStudyMoves();
  update();
}

function exitVariation() {
  if (!state.variation) return;
  state.ply = state.variation.fromPly;
  state.variation = null;
  update();
}

// ---------------- navigation ----------------

function nav(dir: "start" | "prev" | "next" | "end") {
  const v = state.variation;
  if (v) {
    if (dir === "prev") v.idx > 0 ? v.idx-- : exitVariation();
    else if (dir === "next") v.idx = Math.min(v.moves.length, v.idx + 1);
    else if (dir === "end") v.idx = v.moves.length;
    else return exitVariation();
    if (state.variation) update();
    return;
  }
  const n = state.plies.length;
  state.ply = dir === "start" ? 0 : dir === "end" ? n : dir === "prev" ? Math.max(0, state.ply - 1) : Math.min(n, state.ply + 1);
  update();
}

function goPly(ply: number) {
  state.variation = null;
  state.ply = Math.max(0, Math.min(state.plies.length, ply));
  update();
}

// ---------------- game drawer ----------------

const drawerOpen = () => $("#drawer").classList.contains("open");

function setDrawer(open: boolean) {
  const d = $("#drawer");
  d.classList.toggle("open", open);
  d.inert = !open;
  $("#drawer-backdrop").hidden = !open;
  $("#btn-menu").setAttribute("aria-expanded", String(open));
  if (open) (d.querySelector("#game-list li.active") ?? d.querySelector("#game-list li"))?.scrollIntoView({ block: "nearest" });
}

// ---------------- game list ----------------

function outcome(g: ListItem): "win" | "loss" | "draw" | null {
  if (!g.userColor || g.result === "*") return null;
  if (g.result === "1/2-1/2") return "draw";
  return (g.userColor === "white") === (g.result === "1-0") ? "win" : "loss";
}

function renderGameList() {
  const ul = $("#game-list");
  if (state.filter === "reports") return renderReportList();
  if (state.filter === "studies") return renderStudyList();
  const games = state.games.filter((g) => state.filter === "all" || g.source === state.filter);
  if (!games.length) {
    ul.replaceChildren(
      el("li", { class: "empty" }, state.games.length ? "No games from this source." : "No games yet. Set your usernames in Settings and click “Fetch games”, or import a PGN."),
    );
    return;
  }
  ul.replaceChildren(
    ...games.map((g) => {
      const o = outcome(g);
      const opp = g.userColor === "white" ? g.black : g.userColor === "black" ? g.white : null;
      const title = opp ? `vs ${opp.name}${opp.rating ? ` (${opp.rating})` : ""}` : `${g.white.name} – ${g.black.name}`;
      const acc = g.summary && g.userColor ? `${g.summary[g.userColor].accuracy}%` : g.summary ? "✓" : "";
      const src = g.source === "chesscom" ? "Chess.com" : g.source === "lichess" ? "Lichess" : "PGN";
      return el(
        "li",
        { class: state.mode === "game" && state.game?.id === g.id ? "active" : "", onClick: () => openGame(g.id), title: g.opening ?? "" },
        el("span", { class: `res ${o ?? "draw"}` }, o === "win" ? "W" : o === "loss" ? "L" : o === "draw" ? "½" : g.result === "*" ? "…" : g.result.replace("1/2-1/2", "½")),
        el("span", { class: "opp" }, (g.userColor ? (g.userColor === "white" ? "⚪ " : "⚫ ") : "") + title),
        el("span", { class: "acc", title: "Your accuracy" }, acc),
        el("span", { class: "meta" }, `${g.date.slice(0, 10)} · ${src} · ${g.speed ?? g.timeControl ?? ""}${g.opening ? " · " + g.opening : ""}`),
      );
    }),
  );
}

async function loadGames() {
  state.games = await api<ListItem[]>("/api/games");
  renderGameList();
}

// ---------------- game view ----------------

async function openGame(id: string, ply = 0, fromReport: string | null = null) {
  const r = await api<{ game: Game; userColor: Color | null; analysis: GameAnalysis | null }>(`/api/games/${encodeURIComponent(id)}`);
  await loadChat(id);
  state.returnToReport = fromReport;
  setMode("game");
  state.game = r.game;
  state.userColor = r.userColor;
  state.analysis = r.analysis;
  state.analysing = null;
  state.variation = null;
  state.live = null;
  try {
    parsePgn(r.game.pgn);
  } catch (e) {
    status(`Could not parse PGN: ${(e as Error).message}`);
    state.plies = [];
  }
  setDrawer(false);
  state.orientation = r.userColor ?? "white";
  state.ply = Math.min(ply, state.plies.length);
  renderGameList();
  update();
  renderChat();
  if (!state.analysis) startAnalysis(false);
}

let analysisSource: EventSource | null = null;

function startAnalysis(force: boolean) {
  const g = state.game;
  if (!g) return;
  analysisSource?.close();
  state.analysing = { done: 0, total: state.plies.length + 1 };
  renderSummary();
  const es = new EventSource(`/api/games/${encodeURIComponent(g.id)}/analyse${force ? "?force=1" : ""}`);
  analysisSource = es;
  es.addEventListener("progress", (e) => {
    if (state.game?.id !== g.id) return;
    state.analysing = JSON.parse((e as MessageEvent).data);
    renderSummary();
  });
  es.addEventListener("done", (e) => {
    es.close();
    const a = JSON.parse((e as MessageEvent).data) as GameAnalysis;
    const item = state.games.find((x) => x.id === a.gameId);
    if (item) item.summary = a.summary;
    renderGameList();
    if (state.game?.id !== g.id) return;
    state.analysis = a;
    state.analysing = null;
    update();
  });
  es.addEventListener("error", (e) => {
    es.close();
    const data = (e as MessageEvent).data;
    if (state.game?.id === g.id) {
      state.analysing = null;
      renderSummary();
      if (data) status(`Analysis failed: ${JSON.parse(data).message}`);
    }
  });
}

function renderHead() {
  const g = state.game;
  const head = $("#game-head");
  if (state.mode === "study") return renderStudyHead();
  if (!g) {
    head.replaceChildren(el("span", { class: "muted" }, "Open the ☰ menu to pick a game, or start a new analysis board (n)."));
    return;
  }
  const date = new Date(g.date).toLocaleString();
  const back = state.returnToReport;
  head.replaceChildren(
    el(
      "span",
      {},
      back ? el("button", { class: "small back", onClick: () => openReport(back), title: "Back to the pattern report" }, "← Report") : "",
      el("strong", {}, `${g.white.name} – ${g.black.name}`),
      el("span", { class: "muted" }, `  ${g.result}`),
    ),
    el("span", { class: "muted small" }, `${g.opening ?? ""}${g.opening ? " · " : ""}${date}${g.url ? " · " : ""}`, g.url ? el("a", { href: g.url, target: "_blank", rel: "noreferrer" }, "open on site") : ""),
  );
}

function renderSummary() {
  const box = $("#summary");
  if (state.mode === "study") return renderStudySummary();
  const g = state.game;
  if (!g) {
    box.replaceChildren(el("span", { class: "muted" }, "No game selected."));
    return;
  }
  const a = state.analysis;
  const rows: Node[] = [];
  if (a) {
    const hdr = ["", "Accuracy", "?!", "?", "??"].map((h, i) =>
      el("span", { class: "h " + (i === 2 ? "c-inaccuracy" : i === 3 ? "c-mistake" : i === 4 ? "c-blunder" : "") }, h),
    );
    const side = (c: Color) => {
      const p = c === "white" ? g.white : g.black;
      const s = a.summary[c];
      return [
        el("span", {}, `${c === "white" ? "⚪" : "⚫"} ${p.name}${p.rating ? ` (${p.rating})` : ""}${state.userColor === c ? " · you" : ""}`),
        el("strong", {}, `${s.accuracy}%`),
        el("span", { class: "c-inaccuracy" }, String(s.inaccuracies)),
        el("span", { class: "c-mistake" }, String(s.mistakes)),
        el("span", { class: "c-blunder" }, String(s.blunders)),
      ];
    };
    rows.push(el("div", { class: "players" }, ...hdr, ...side("white"), ...side("black")));
    rows.push(
      el(
        "div",
        { class: "muted small", style: "margin-top:6px;display:flex;gap:8px;align-items:center" },
        `${a.engine}, depth ${a.depth}`,
        el("button", { class: "small", onClick: () => startAnalysis(true), disabled: !!state.analysing }, "Re-analyse"),
      ),
    );
  } else if (state.analysing) {
    const { done, total } = state.analysing;
    rows.push(
      el("div", {}, `Stockfish is analysing… ${done}/${total} positions`),
      el("div", { class: "progress" }, el("div", { style: `width:${(100 * done) / Math.max(1, total)}%` })),
    );
  } else {
    rows.push(el("button", { class: "primary", onClick: () => startAnalysis(false) }, "Analyse with Stockfish"));
  }
  box.replaceChildren(...rows);
}

function renderGraph() {
  const box = $("#graph");
  const a = state.analysis;
  if (!a || !a.moves.length) {
    box.replaceChildren();
    return;
  }
  const n = a.moves.length;
  const wins = [a.moves[0]!.winBefore, ...a.moves.map((m) => m.winAfter)];
  const pts = wins.map((w, i) => `${i},${(100 - w).toFixed(1)}`).join(" ");
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${n} 100`);
  svg.setAttribute("preserveAspectRatio", "none");
  const mk = (tag: string, attrs: Record<string, string | number>) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    svg.append(e);
    return e;
  };
  mk("polygon", { points: `0,100 ${pts} ${n},100`, fill: "#eeeae4" });
  mk("line", { x1: 0, x2: n, y1: 50, y2: 50, stroke: "#888", "stroke-width": 1, "vector-effect": "non-scaling-stroke", "stroke-dasharray": "3 3" });
  for (const m of a.moves) {
    const c = m.classification === "blunder" ? "#e5534b" : m.classification === "mistake" ? "#e69a3c" : m.classification === "inaccuracy" ? "#e6c74c" : null;
    if (c) mk("line", { x1: m.ply, x2: m.ply, y1: 0, y2: 100, stroke: c, "stroke-width": 2, "vector-effect": "non-scaling-stroke", opacity: 0.8 });
  }
  const cur = state.variation ? state.variation.fromPly : state.ply;
  mk("line", { x1: cur, x2: cur, y1: 0, y2: 100, stroke: "#5b9bd5", "stroke-width": 2, "vector-effect": "non-scaling-stroke" });
  svg.addEventListener("click", (e) => {
    const r = svg.getBoundingClientRect();
    goPly(Math.round(((e.clientX - r.left) / r.width) * n));
  });
  box.replaceChildren(svg);
}

function renderMoves() {
  const box = $("#moves");
  const a = state.analysis;
  const cells: Node[] = [];
  const startBlack = state.startFen.split(" ")[1] === "b";
  const firstNum = Number(state.startFen.split(" ")[5]);
  const curPly = state.variation ? state.variation.fromPly : state.ply;
  let current: HTMLElement | null = null;
  const cell = (i: number) => {
    const p = state.plies[i]!;
    const cls = a?.moves[i]?.classification;
    const span = el(
      "span",
      { class: "mv" + (i + 1 === curPly ? " current" : ""), onClick: () => goPly(i + 1) },
      p.san,
      cls && GLYPH[cls] ? el("span", { class: `glyph c-${cls}` }, GLYPH[cls]) : "",
    );
    if (i + 1 === curPly) current = span;
    return span;
  };
  let i = 0;
  let num = firstNum;
  if (startBlack && state.plies.length) {
    cells.push(el("span", { class: "num" }, `${num}`), el("span", { class: "mv" }, "…"), cell(0));
    i = 1;
    num++;
  }
  for (; i < state.plies.length; i += 2, num++) {
    cells.push(el("span", { class: "num" }, `${num}`), cell(i), i + 1 < state.plies.length ? cell(i + 1) : el("span"));
  }
  box.replaceChildren(...cells);
  // Scroll only the move list (scrollIntoView would also scroll the board column).
  const cur = current as HTMLElement | null;
  if (cur) {
    const top = cur.offsetTop;
    if (top < box.scrollTop || top + cur.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top - box.clientHeight / 2;
  }
}

function renderMoveInfo() {
  const box = $("#move-info");
  if (state.mode === "study") return renderStudyMoveInfo();
  const a = state.analysis;
  if (state.variation || state.ply === 0 || !a) {
    box.replaceChildren(
      el("span", { class: "muted small" }, state.variation ? "Exploring a side line. Ask the coach about it, or go back to the game." : a ? "Use ← → or click moves. Drag pieces to try your own ideas." : ""),
    );
    return;
  }
  const m: MoveAnalysis = a.moves[state.ply - 1]!;
  const lost = m.winLoss >= 1 ? ` (−${m.winLoss.toFixed(0)}% win chance)` : "";
  const parts: (Node | string)[] = [
    el("div", { class: "title" }, `${moveLabel(m.ply, m.san)}  `, el("span", { class: `c-${m.classification}` }, LABEL[m.classification] ?? m.classification), el("span", { class: "muted" }, lost)),
    el("div", { class: "muted small" }, `Eval ${fmtScore(m.evalBefore)} → ${fmtScore(m.evalAfter)}${m.tags.includes("missed-mate") ? " · missed a forced mate" : ""}${m.tags.includes("allows-mate") ? " · allows a forced mate" : ""}${m.clock ? ` · clock ${m.clock}` : ""}`),
  ];
  if (m.best && m.best.uci !== m.uci && ["inaccuracy", "mistake", "blunder", "good"].includes(m.classification)) {
    parts.push(
      el(
        "div",
        {},
        "Best was ",
        el("button", { class: "linebtn", onClick: () => showAlternative(m.ply, m.best!.line), title: "Show the engine line on the board" }, m.best.san),
        el("span", { class: "muted small" }, `  ${m.best.line.slice(1, 7).join(" ")}`),
      ),
    );
  }
  if (m.lineAfter.length && ["inaccuracy", "mistake", "blunder"].includes(m.classification)) {
    parts.push(
      el(
        "div",
        {},
        "Punishment: ",
        el("button", { class: "linebtn", onClick: () => startVariationLine(currentFen(), m.lineAfter), title: "Show on the board" }, m.lineAfter.slice(0, 6).join(" ")),
      ),
    );
  }
  box.replaceChildren(...parts);
}

function update() {
  if (state.mode === "report") return;
  $("#board-col").classList.toggle("editing", !!state.editor);
  ($("#btn-analyse-here") as HTMLButtonElement).hidden = state.mode !== "game" || !state.game;
  if (state.editor) {
    renderHead();
    renderBoard();
    renderEditorPanel();
    return;
  }
  $("#editor-panel").hidden = true;
  ($("#opt-live").parentElement as HTMLElement).hidden = state.mode === "study"; // always on there
  $("#graph").hidden = state.mode === "study"; // no stored review to plot
  // Keep game + ply in the URL so a reload (or bookmark) returns to the same position.
  const plyNow = state.variation ? state.variation.fromPly : state.ply;
  if (state.study) history.replaceState(null, "", `#study:${encodeURIComponent(state.study.id)}@${plyNow}`);
  else if (state.game) history.replaceState(null, "", `#${encodeURIComponent(state.game.id)}@${state.variation ? state.variation.fromPly : state.ply}`);
  renderHead();
  renderBoard();
  renderEvalBar();
  renderVariationBar();
  renderSummary();
  renderGraph();
  renderMoves();
  renderMoveInfo();
  if (state.live && state.live.fen !== currentFen()) state.live = null;
  renderEngineLines();
  scheduleLive();
}

// ---------------- chat ----------------

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

marked.use({
  renderer: {
    // Never render raw HTML from model output.
    html: ({ text }) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;"),
  },
  extensions: [
    {
      // The coach writes playable lines as [[5.Bb3 d6 6.d4]] or [[<FEN> | 23...Nf5 24.g3]] (see COACH_PROMPT).
      name: "chessline",
      level: "inline",
      start: (src: string) => src.indexOf("[["),
      tokenizer(src: string) {
        const m = /^\[\[([^\[\]\n]+)\]\]/.exec(src);
        if (!m) return;
        const body = m[1]!;
        const bar = body.lastIndexOf("|");
        const fen = bar >= 0 ? body.slice(0, bar).trim() : "";
        const moves = (bar >= 0 ? body.slice(bar + 1) : body).trim();
        if (!moves) return;
        return { type: "chessline", raw: m[0], fen, moves };
      },
      renderer: (t: any) =>
        `<button type="button" class="chatline" data-moves="${escAttr(t.moves)}" data-fen="${escAttr(t.fen)}" title="Show this line on the board">▶ ${escAttr(t.moves)}</button>`,
    },
  ],
});

/** Parse a line as the coach writes it ("5.Bb3 d6 6.d4 Nxd4 8.Qxd4?? c5") into bare SAN, plus the move number it starts at. */
function parseChatLine(text: string): { sans: string[]; start: { move: number; side: "w" | "b" } | null } {
  const head = /^\s*(\d+)\s*(\.\.\.|…|\.)/.exec(text);
  const start = head ? { move: Number(head[1]), side: head[2] === "." ? ("w" as const) : ("b" as const) } : null;
  const sans = text
    .replace(/(?<![A-Za-z0-9])\d+\s*(\.\.\.|…|\.)/g, " ")
    .split(/[\s,]+/)
    .map((s) => s.replace(/[.,;:]+$/, "").replace(/[!?+#]+$/, "").replace(/^0-0-0$/, "O-O-O").replace(/^0-0$/, "O-O"))
    .filter((s) => s && !/^(1-0|0-1|1\/2-1\/2|½-½|\*)$/.test(s));
  return { sans, start };
}

/** The moves from the start position to the position shown on the board. */
function currentPath(): Ply[] {
  const v = state.variation;
  return v ? [...state.plies.slice(0, v.fromPly), ...v.moves.slice(0, v.idx)] : state.plies.slice(0, state.ply);
}

const samePosition = (a: string, b: string) => a.split(" ").slice(0, 4).join(" ") === b.split(" ").slice(0, 4).join(" ");

/**
 * Play a line from the coach on the board. It starts from the given FEN, or else from the position where it is legal
 * (and matches its move number): the shown position first, then the side line, then the main line nearest to here.
 * Moves already on the main line are stepped through; the rest becomes a side line.
 */
function playChatLine(text: string, fen: string) {
  if (state.mode === "report" || state.editor) return status("Open the game to see this line on the board.");
  const { sans, start } = parseChatLine(text);
  if (!sans.length) return;
  const fenAt = (path: Ply[]) => (path.length ? path[path.length - 1]!.fen : state.startFen);

  const anchors: Ply[][] = [currentPath()];
  const v = state.variation;
  if (v) for (let i = 0; i <= v.moves.length; i++) anchors.push([...state.plies.slice(0, v.fromPly), ...v.moves.slice(0, i)]);
  const here = v ? v.fromPly : state.ply;
  const mainPlies = Array.from({ length: state.plies.length + 1 }, (_, i) => i).sort((a, b) => Math.abs(a - here) - Math.abs(b - here));
  for (const i of mainPlies) anchors.push(state.plies.slice(0, i));

  let best: { path: Ply[]; line: Ply[]; score: number } | null = null;
  for (const path of anchors) {
    const at = fenAt(path);
    if (fen && !samePosition(fen, at)) continue;
    const line = playLine(at, sans);
    if (!line.length) continue;
    const [, side, , , , moveNo] = at.split(" ");
    const numberOk = !start || (start.side === side && start.move === Number(moveNo));
    const score = (line.length === sans.length ? 1000 : line.length) * 2 + (numberOk ? 1 : 0);
    if (!best || score > best.score) best = { path, line, score };
  }
  if (!best) return status(fen ? "This line starts from a position that is not on the board." : "This line can't be played from any position on the board.");

  const target = [...best.path, ...best.line];
  let k = 0;
  while (k < target.length && k < state.plies.length && target[k]!.uci === state.plies[k]!.uci) k++;
  const first = best.path.length + 1; // show the line's first move
  if (k === target.length) goPly(first);
  else {
    state.variation = { fromPly: k, moves: target.slice(k), idx: Math.max(1, first - k) };
    update();
  }
  status(best.line.length < sans.length ? `Only the first ${best.line.length} moves of this line are legal here.` : "");
}

function chatFor(id: string): ChatMsg[] {
  let c = state.chats.get(id);
  if (!c) state.chats.set(id, (c = []));
  return c;
}

/** Fetch a saved chat once (afterwards the in-memory copy is kept in step with the server). */
async function loadChat(id: string) {
  if (state.chats.has(id)) return;
  try {
    const chat = await api<{ entries: ChatMsg[] }>(chatUrl(id));
    if (!state.chats.has(id)) state.chats.set(id, chat.entries.map((e) => ({ ...e, tools: e.tools ?? [] })));
  } catch (e) {
    status(`Could not load the saved chat: ${(e as Error).message}`);
  }
}

async function newConversation() {
  const key = chatKey();
  if (!key || state.chatBusy) return;
  try {
    const chat = await api<{ entries: ChatMsg[] }>(chatUrl(key), { method: "DELETE" });
    state.chats.set(key, chat.entries.map((e) => ({ ...e, tools: e.tools ?? [] })));
  } catch (e) {
    status(`Could not start a new conversation: ${(e as Error).message}`);
  }
  if (chatKey() === key) renderChat();
}

function renderChat() {
  const log = $("#chat-log");
  const key = chatKey();
  const isReport = state.mode === "report";
  const isStudy = state.mode === "study";
  $("#btn-patterns").hidden = !isReport;
  $("#btn-review").hidden = isReport || isStudy;
  $("#btn-explain").hidden = isReport;
  $("#btn-assess").hidden = !isStudy;
  ($("#chat-input") as HTMLTextAreaElement).placeholder = isReport
    ? "Ask about your patterns… (Enter to send, Shift+Enter for newline)"
    : isStudy
      ? "Ask about this position, a plan, or an idea you want to try… (Enter to send, Shift+Enter for newline)"
      : "Ask about this position or game… (Enter to send, Shift+Enter for newline)";
  if (!key) {
    log.replaceChildren(
      el(
        "div",
        { class: "muted small" },
        isReport ? "The coach can discuss the report once it is ready." : isStudy ? "Set up the position, then start the board to talk about it." : "Open a game to talk about it.",
      ),
    );
    return;
  }
  const c = chatFor(key);
  if (!c.length) {
    log.replaceChildren(
      el(
        "div",
        { class: "muted small" },
        isReport
          ? "Ask the coach about the patterns in these games. It sees the whole report, and can look up any of the games and run the engine itself."
          : isStudy
            ? "Discuss this board with the coach: plans, candidate moves, an opening idea, or a scenario you want to understand. It sees the moves and the position on the board, and checks its claims with Stockfish."
            : "Ask the coach anything about this game. It sees the Stockfish review and the position on the board, and can run the engine itself. Runs `claude -p` on your machine, using your Claude subscription.",
      ),
    );
    return;
  }
  log.replaceChildren(
    ...c.map((m) => {
      if (m.role === "divider") return el("div", { class: "chat-divider" }, "new conversation");
      if (m.role === "user") return el("div", { class: "msg user" }, m.text);
      const body = el("div", { class: "md" + (m.pending ? " typing" : "") });
      body.innerHTML = marked.parse(m.text || (m.pending ? "" : "…"), { async: false }) as string;
      for (const b of body.querySelectorAll<HTMLButtonElement>("button.chatline")) {
        if (isReport) b.disabled = true;
        else b.onclick = () => playChatLine(b.dataset.moves ?? "", b.dataset.fen ?? "");
      }
      return el(
        "div",
        { class: "msg assistant" },
        m.tools.length ? el("div", { class: "tools" }, m.tools.map((t) => `⚙ ${t}`).join("  ")) : "",
        body,
        m.error ? el("div", { class: "err small" }, m.error) : "",
      );
    }),
  );
  log.scrollTop = log.scrollHeight;
}

async function ask(question: string) {
  const key = chatKey();
  if (!key || state.chatBusy || !question.trim()) return;
  const c = chatFor(key);
  const v = state.mode !== "report" ? state.variation : null;
  c.push({ role: "user", text: question, tools: [] });
  const reply: ChatMsg = { role: "assistant", text: "", tools: [], pending: true };
  c.push(reply);
  state.chatBusy = true;
  setChatBusy(true);
  renderChat();
  try {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        key.startsWith("report:")
          ? { reportId: key.slice(7), question }
          : {
              ...(key.startsWith("study:") ? { studyId: key.slice(6) } : { gameId: key }),
              question,
              ply: v ? v.fromPly : state.ply,
              variation: v && v.idx > 0 ? { fromPly: v.fromPly, moves: v.moves.slice(0, v.idx).map((m) => m.san), fen: currentFen() } : undefined,
            },
      ),
    });
    let pendingRender = false;
    const rerender = () => {
      if (pendingRender) return;
      pendingRender = true;
      requestAnimationFrame(() => {
        pendingRender = false;
        if (chatKey() === key) renderChat();
      });
    };
    await readSse(res, (event, ev) => {
      if (event === "text") reply.text += ev.text;
      else if (event === "tool") reply.tools.push(ev.name);
      else if (event === "done") {
        if (ev.error) reply.error = ev.error;
      } else if (event === "error") reply.error = ev.message;
      rerender();
    });
  } catch (e) {
    reply.error = (e as Error).message;
  } finally {
    reply.pending = false;
    state.chatBusy = false;
    setChatBusy(false);
    if (chatKey() === key) renderChat();
  }
}

/** Read a server-sent-event response from fetch (used for POST streams, which EventSource can't do). */
async function readSse(res: Response, onEvent: (event: string, data: any) => void) {
  if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const event = block.match(/^event: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (event && data) onEvent(event, JSON.parse(data));
    }
  }
}

function setChatBusy(busy: boolean) {
  for (const s of ["#btn-review", "#btn-explain", "#btn-assess", "#btn-patterns", "#btn-newchat", "#chat-form button"]) ($(s) as HTMLButtonElement).disabled = busy;
}


// ---------------- pattern reports ----------------

const PATTERNS_QUESTION =
  "Go through this report and tell me the two or three patterns in my play that cost me the most. For each, show me concrete examples from my games and tell me how to practise it.";

function setMode(mode: Mode) {
  state.mode = mode;
  if (mode !== "study") {
    state.study = null;
    state.editor = null;
  }
  $("#board-col").hidden = mode === "report";
  $("#report-col").hidden = mode !== "report";
  if (mode === "report") {
    state.live = null;
    clearTimeout(liveTimer);
  }
}

async function loadReports() {
  try {
    state.reports = await api<ReportListItem[]>("/api/reports");
  } catch (e) {
    status(`Could not load reports: ${(e as Error).message}`);
  }
  if (state.filter === "reports") renderGameList();
}

function filterText(f: ReportFilter) {
  const src = f.source === "chesscom" ? "Chess.com" : f.source === "lichess" ? "Lichess" : f.source === "pgn" ? "PGN" : null;
  return [`Last ${f.count}`, f.speed, src, f.color ? `as ${f.color}` : null].filter(Boolean).join(" · ");
}

function renderReportList() {
  const ul = $("#game-list");
  const items: Node[] = [
    el("li", { class: "new-report", onClick: openReportDialog }, el("span", { class: "res draw" }, "+"), el("span", { class: "opp" }, "New pattern report…")),
  ];
  if (state.reportJob)
    items.push(
      el(
        "li",
        { class: state.mode === "report" && !state.report ? "active" : "", onClick: showReportJob },
        el("span", { class: "res draw" }, "…"),
        el("span", { class: "opp" }, filterText(state.reportJob.filter)),
        el("span", { class: "meta" }, "being created"),
      ),
    );
  for (const r of state.reports) {
    const t = r.totals;
    items.push(
      el(
        "li",
        { class: state.mode === "report" && state.report?.id === r.id ? "active" : "", onClick: () => openReport(r.id) },
        el("span", { class: "res draw" }, String(t.games)),
        el("span", { class: "opp" }, filterText(r.filter)),
        el("span", { class: "acc", title: "Average accuracy" }, `${t.accuracy}%`),
        el("span", { class: "meta" }, `${new Date(r.createdAt).toLocaleString()} · +${t.wins} =${t.draws} −${t.losses} · ${t.blundersPerGame} ??/game`),
      ),
    );
  }
  if (!state.reports.length && !state.reportJob) items.push(el("li", { class: "empty" }, "No reports yet."));
  ul.replaceChildren(...items);
}

async function openReport(id: string) {
  try {
    state.report = await api<Report & { title: string }>(`/api/reports/${encodeURIComponent(id)}`);
  } catch (e) {
    status(`Could not open the report: ${(e as Error).message}`);
    return;
  }
  await loadChat(`report:${id}`);
  setMode("report");
  setDrawer(false);
  history.replaceState(null, "", `#report:${encodeURIComponent(id)}`);
  renderReport();
  renderChat();
  renderGameList();
}

function showReportJob() {
  state.report = null;
  setMode("report");
  setDrawer(false);
  renderReport();
  renderChat();
  renderGameList();
}

// ---- creating ----

function readReportForm(): ReportFilter {
  const f = $("#report-form") as HTMLFormElement;
  const get = (n: string) => (f.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement).value;
  const out: ReportFilter = { count: Number(get("count")) || 20 };
  if (get("speed")) out.speed = get("speed");
  if (get("source")) out.source = get("source") as ReportFilter["source"];
  if (get("color")) out.color = get("color") as ReportFilter["color"];
  return out;
}

let previewReq = 0;
async function previewReport() {
  const req = ++previewReq;
  const box = $("#report-preview");
  const btn = $("#btn-create-report") as HTMLButtonElement;
  try {
    const p = await api<{ games: number; missing: number }>("/api/reports/preview", { method: "POST", body: JSON.stringify(readReportForm()) });
    if (req !== previewReq) return;
    btn.disabled = !p.games || !!state.reportJob;
    box.textContent = !p.games
      ? "No finished games of yours match. Check your usernames in Settings, or fetch games first."
      : `${p.games} games match.` +
        (p.missing
          ? ` ${p.missing} still need the engine first at depth ${state.config?.batchDepth ?? 12} (roughly ${minutesFor(p.missing, state.config?.batchDepth ?? 12)}). You can keep using the app meanwhile.`
          : " All are analysed already.") +
        (state.reportJob ? " (Another report is still being created.)" : "");
  } catch (e) {
    if (req === previewReq) box.textContent = (e as Error).message;
  }
}

function depthText(r: Pick<Report, "depth" | "maxDepth">): string {
  return r.maxDepth && r.maxDepth !== r.depth ? `${r.depth}–${r.maxDepth}` : String(r.depth);
}

/** Rough time for analysing `games` games: ~1 min per game at depth 16, each depth step ~1.5× the work. */
function minutesFor(games: number, depth: number): string {
  const min = games * Math.pow(1.5, depth - 16);
  return min < 1 ? "under a minute" : `${Math.round(min)} min`;
}

function openReportDialog() {
  const d = $("#dlg-report") as HTMLDialogElement;
  d.returnValue = "";
  d.showModal();
  previewReport();
}

async function createReport(filter: ReportFilter) {
  if (state.reportJob) return;
  state.reportJob = { filter, progress: null };
  state.filter = "reports";
  document.querySelectorAll<HTMLButtonElement>("#source-tabs button").forEach((x) => x.classList.toggle("active", x.dataset.src === "reports"));
  showReportJob();
  let report: (Report & { title?: string }) | null = null;
  try {
    const res = await fetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(filter) });
    let lastRender = 0;
    await readSse(res, (event, data) => {
      if (event === "progress") {
        state.reportJob!.progress = data;
        const now = performance.now();
        if (now - lastRender > 200 && state.mode === "report" && !state.report) {
          lastRender = now;
          renderReport();
        }
        // A newly analysed game: show its accuracy in the list.
        if (data.done && data.done === data.total) loadGames();
      } else if (event === "done") report = data;
      else if (event === "error") throw new Error(data.message);
    });
    if (!report) throw new Error("The report was not finished.");
  } catch (e) {
    state.reportJob.error = (e as Error).message;
    if (state.mode === "report" && !state.report) renderReport();
    status(`Report failed: ${(e as Error).message}`);
    return;
  }
  const watching = state.mode === "report" && !state.report;
  state.reportJob = null;
  await Promise.all([loadReports(), loadGames()]);
  const r = report as Report;
  if (watching) {
    await openReport(r.id);
    ask(PATTERNS_QUESTION);
  } else status(`Pattern report ready: open it from ☰ → Reports.`);
}

// ---- rendering ----

const pctText = (x: number | null | undefined) => (x == null ? "–" : `${Math.round(x * 100)}%`);

function card(label: string, value: Node | string, sub?: Node | string) {
  return el("div", { class: "card" }, el("div", { class: "card-label" }, label), el("div", { class: "card-value" }, value), sub ? el("div", { class: "card-sub" }, sub) : "");
}

function section(title: string, hint: string | null, ...children: (Node | string | null | false)[]) {
  return el("section", { class: "rsec" }, el("h3", {}, title, hint ? el("span", { class: "muted small" }, `  ${hint}`) : ""), ...children);
}

function exampleRow(e: Example, reportId: string) {
  return el(
    "li",
    { class: "ex", onClick: () => openGame(e.gameId, e.ply, reportId), title: "Open this move on the board" },
    el("span", { class: "ex-move" }, e.move),
    el("span", { class: "c-blunder small" }, `−${Math.round(e.winLoss)}%`),
    el("span", { class: "muted small ex-rest" }, [e.best ? `best ${e.best}` : null, e.note, `vs ${e.opponent}`, e.date.slice(0, 10), e.clock ? `⏱ ${e.clock}` : null].filter(Boolean).join(" · ")),
  );
}

function exampleList(list: Example[], reportId: string, open = false) {
  if (!list.length) return null;
  const d = el("details", { class: "examples" }, el("summary", { class: "small" }, `${list.length} example${list.length > 1 ? "s" : ""}`), el("ul", {}, ...list.map((e) => exampleRow(e, reportId))));
  d.open = open;
  return d;
}

function bar(fraction: number, cls = "") {
  return el("div", { class: "bar" }, el("div", { class: `bar-fill ${cls}`, style: `width:${Math.max(0, Math.min(1, fraction)) * 100}%` }));
}

function trendSvg(r: Report) {
  const games = [...r.stats.games].reverse(); // oldest first
  const NS = "http://www.w3.org/2000/svg";
  const W = 100 * Math.max(games.length - 1, 1);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `-30 -6 ${W + 60} 112`);
  svg.setAttribute("preserveAspectRatio", "none");
  const mk = (tag: string, attrs: Record<string, string | number>, title?: string) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    if (title) {
      const t = document.createElementNS(NS, "title");
      t.textContent = title;
      e.append(t);
    }
    svg.append(e);
    return e;
  };
  const x = (i: number) => (games.length > 1 ? (i * W) / (games.length - 1) : W / 2);
  const y = (acc: number) => 100 - acc;
  for (const level of [50, 75, 90]) mk("line", { x1: -30, x2: W + 30, y1: y(level), y2: y(level), stroke: "#555", "stroke-width": 1, "vector-effect": "non-scaling-stroke", "stroke-dasharray": "2 4" });
  mk("polyline", { points: games.map((g, i) => `${x(i)},${y(g.accuracy)}`).join(" "), fill: "none", stroke: "#9a958e", "stroke-width": 1.5, "vector-effect": "non-scaling-stroke" });
  games.forEach((g, i) => {
    const color = g.result === "win" ? "#6fbf73" : g.result === "loss" ? "#e5534b" : "#9a958e";
    // A wide invisible hit area: the dots themselves are squashed by the non-uniform scaling.
    const hit = mk("rect", { x: x(i) - 40, y: -6, width: 80, height: 112, fill: "transparent", style: "cursor:pointer" }, `${g.date.slice(0, 10)} vs ${g.opponent}: ${g.result}, ${g.accuracy}%`);
    hit.addEventListener("click", () => openGame(g.id, 0, r.id));
    mk("line", { x1: x(i), x2: x(i), y1: y(g.accuracy), y2: y(g.accuracy), stroke: color, "stroke-width": 8, "stroke-linecap": "round", "vector-effect": "non-scaling-stroke", "pointer-events": "none" });
  });
  return el("div", { class: "trend" }, svg as unknown as Node, el("div", { class: "muted small trend-legend" }, "Accuracy per game, oldest → newest · green win, red loss, grey draw · click a game to open it"));
}

function renderReport() {
  const col = $("#report-col");
  const r = state.report;
  if (!r) {
    const job = state.reportJob;
    if (!job) {
      col.replaceChildren(el("div", { class: "muted" }, "Pick a report from ☰ → Reports, or create a new one."));
      return;
    }
    const p = job.progress;
    col.replaceChildren(
      el("div", { class: "report-head" }, el("h2", {}, "Creating pattern report"), el("span", { class: "muted small" }, filterText(job.filter))),
      job.error
        ? el("div", { class: "c-blunder" }, job.error)
        : el(
            "div",
            { class: "rsec" },
            el("div", {}, p ? `Game ${p.game} of ${p.games}${p.cached ? " (already analysed)" : p.total ? `: Stockfish ${p.done}/${p.total} positions` : ""}` : "Selecting games…"),
            el("div", { class: "progress" }, el("div", { style: `width:${p ? (100 * (p.game - 1 + (p.total ? p.done / p.total : 0))) / p.games : 0}%` })),
            el("p", { class: "muted small" }, "Games that were analysed before are reused. You can open other games meanwhile; the report keeps going and appears under Reports when done."),
          ),
    );
    return;
  }

  const s = r.stats;
  const t = s.totals;
  const id = r.id;
  const phaseMax = Math.max(...Object.values(s.phases).map((p) => p.perMove), 0.1);
  const typeTotal = s.mistakeTypes.reduce((a, m) => a + m.count, 0) || 1;
  const missed = s.punish.chances - s.punish.taken;

  const parts: (Node | null)[] = [
    el(
      "div",
      { class: "report-head" },
      el("h2", {}, "Patterns: ", r.title),
      el("span", { class: "muted small" }, `${new Date(r.createdAt).toLocaleString()} · ${r.engine}, depth ${depthText(r)} · your moves only`),
    ),
    el(
      "div",
      { class: "cards" },
      card("Score", `+${t.wins} =${t.draws} −${t.losses}`, `${t.games} games`),
      card("Accuracy", `${t.accuracy}%`, `⚪ ${t.accuracyWhite ?? "–"}% · ⚫ ${t.accuracyBlack ?? "–"}%`),
      card(
        "Errors per game",
        el("span", {}, el("span", { class: "c-inaccuracy" }, `${t.inaccuraciesPerGame}`), " / ", el("span", { class: "c-mistake" }, `${t.mistakesPerGame}`), " / ", el("span", { class: "c-blunder" }, `${t.blundersPerGame}`)),
        "?! / ? / ??",
      ),
      card("Punished", s.punish.chances ? `${s.punish.taken}/${s.punish.chances}` : "–", "opponent mistakes"),
    ),
    s.games.length > 1 ? trendSvg(r) : null,

    section(
      "Where your win chances go",
      "average win% lost per move",
      el(
        "div",
        { class: "rows" },
        ...(["opening", "middlegame", "endgame"] as const)
          .filter((k) => s.phases[k].moves)
          .flatMap((k) => {
            const p = s.phases[k];
            return [
              el("span", { class: "row-label" }, k[0]!.toUpperCase() + k.slice(1)),
              bar(p.perMove / phaseMax, "fill-loss"),
              el("span", { class: "small" }, `${p.perMove}%`),
              el(
                "span",
                { class: "muted small" },
                `${p.moves} moves · `,
                el("span", { class: "c-inaccuracy" }, `${p.inaccuracies}?!`),
                " ",
                el("span", { class: "c-mistake" }, `${p.mistakes}?`),
                " ",
                el("span", { class: "c-blunder" }, `${p.blunders}??`),
              ),
            ];
          }),
      ),
    ),

    section(
      "Kinds of mistakes",
      "your mistakes and blunders, sorted by a heuristic on the engine lines",
      s.mistakeTypes.length
        ? el(
            "div",
            { class: "types" },
            ...s.mistakeTypes.map((m) =>
              el(
                "div",
                { class: "type" },
                el("div", { class: "rows" }, el("span", { class: "row-label wide" }, m.label), bar(m.count / typeTotal, "fill-mistake"), el("strong", { class: "small" }, String(m.count))),
                exampleList(m.examples, id),
              ),
            ),
          )
        : el("div", { class: "muted small" }, "No mistakes or blunders. Nice."),
    ),

    section(
      "Punishing your opponents' mistakes",
      "after the opponent lost ≥10% win chance, did your next move keep it?",
      s.punish.chances
        ? el(
            "div",
            {},
            el("div", { class: "rows" }, el("span", { class: "row-label" }, "Kept the gain"), bar(s.punish.taken / s.punish.chances, "fill-good"), el("strong", { class: "small" }, pctText(s.punish.taken / s.punish.chances))),
            el("div", { class: "muted small" }, `${s.punish.taken} of ${s.punish.chances} chances taken, ${missed} missed.`),
            exampleList(s.punish.missed, id),
          )
        : el("div", { class: "muted small" }, "Your opponents made no clear mistakes in these games."),
    ),

    section(
      "Converting and defending",
      null,
      el(
        "div",
        { class: "rows" },
        el("span", { class: "row-label" }, "Winning positions won"),
        s.conversion.winning ? bar(s.conversion.converted / s.conversion.winning, "fill-good") : el("span"),
        el("strong", { class: "small" }, `${s.conversion.converted}/${s.conversion.winning}`),
        el("span", { class: "muted small" }, "reached ≥85% win chance after move 10"),
        el("span", { class: "row-label" }, "Lost positions saved"),
        s.conversion.losing ? bar(s.conversion.saved / s.conversion.losing, "fill-good") : el("span"),
        el("strong", { class: "small" }, `${s.conversion.saved}/${s.conversion.losing}`),
        el("span", { class: "muted small" }, "fell to ≤15% win chance"),
      ),
      s.conversion.spoiled.length
        ? exampleList(
            s.conversion.spoiled.map((e) => ({ ...e, note: `peak ${e.peak}%, ended in a ${e.result}` })),
            id,
          )
        : null,
    ),

    s.time.movesWithClock
      ? section(
          "On the clock",
          "mistakes + blunders per move",
          el(
            "div",
            { class: "rows" },
            el("span", { class: "row-label" }, "Enough time"),
            bar(s.time.errorRateNormal ?? 0, "fill-mistake"),
            el("strong", { class: "small" }, pctText(s.time.errorRateNormal)),
            el("span", { class: "muted small" }, `${s.time.movesWithClock - s.time.lowTimeMoves} moves`),
            el("span", { class: "row-label" }, "Low on time"),
            bar(s.time.errorRateLow ?? 0, "fill-mistake"),
            el("strong", { class: "small" }, pctText(s.time.errorRateLow)),
            el("span", { class: "muted small" }, `${s.time.lowTimeMoves} moves (<10% of base time or <15s)`),
          ),
        )
      : null,

    section(
      "Openings",
      "your win% after move 12 (50% = equal)",
      el(
        "div",
        { class: "table openings" },
        ...["Opening", "", "Games", "W/D/L", "After move 12"].map((h) => el("span", { class: "h" }, h)),
        ...s.openings.flatMap((o) => [
          el("span", {}, o.name),
          el("span", {}, o.color === "white" ? "⚪" : "⚫"),
          el("span", {}, String(o.games)),
          el("span", {}, el("span", { class: "c-best" }, String(o.wins)), "/", String(o.draws), "/", el("span", { class: "c-blunder" }, String(o.losses))),
          el("span", { class: o.winAt12 == null ? "muted" : o.winAt12 < 40 ? "c-blunder" : o.winAt12 > 60 ? "c-best" : "" }, o.winAt12 == null ? "–" : `${o.winAt12}%`),
        ]),
      ),
    ),

    section(
      "Games",
      null,
      el(
        "ul",
        { class: "report-games" },
        ...s.games.map((g) =>
          el(
            "li",
            { onClick: () => openGame(g.id, 0, id) },
            el("span", { class: `res ${g.result}` }, g.result === "win" ? "W" : g.result === "loss" ? "L" : "½"),
            el("span", {}, `${g.color === "white" ? "⚪" : "⚫"} vs ${g.opponent}${g.opponentRating ? ` (${g.opponentRating})` : ""}`),
            el("span", { class: "small" }, `${g.accuracy}%`),
            el(
              "span",
              { class: "small" },
              el("span", { class: "c-mistake" }, `${g.mistakes}?`),
              " ",
              el("span", { class: "c-blunder" }, `${g.blunders}??`),
            ),
            el("span", { class: "muted small" }, `${g.date.slice(0, 10)}${g.opening ? " · " + g.opening : ""}`),
          ),
        ),
      ),
    ),
  ];
  col.replaceChildren(...parts.filter((x): x is Node => !!x));
}

// ---------------- analysis boards ----------------

const ASSESS_QUESTION =
  "What's going on in the position on the board? Who stands better and why, what are the plans for both sides, and which candidate moves should the side to move consider?";

async function loadStudies() {
  try {
    state.studies = await api<StudyListItem[]>("/api/studies");
  } catch (e) {
    status(`Could not load analysis boards: ${(e as Error).message}`);
  }
  if (state.filter === "studies") renderGameList();
}

function showListTab(src: string) {
  state.filter = src;
  document.querySelectorAll<HTMLButtonElement>("#source-tabs button").forEach((x) => x.classList.toggle("active", x.dataset.src === src));
  renderGameList();
}

function renderStudyList() {
  const ul = $("#game-list");
  const items: Node[] = [
    el("li", { class: "new-report", onClick: openStudyDialog }, el("span", { class: "res draw" }, "+"), el("span", { class: "opp" }, "New analysis board…")),
  ];
  for (const s of state.studies) {
    const start = s.from ? "from a game" : s.startFen.startsWith("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w") ? "start position" : "custom position";
    items.push(
      el(
        "li",
        { class: state.mode === "study" && state.study?.id === s.id ? "active" : "", onClick: () => openStudy(s.id) },
        el("span", { class: "res draw" }, "♟"),
        el("span", { class: "opp" }, s.title),
        el("span", { class: "acc" }, ""),
        el("span", { class: "meta" }, `${new Date(s.updatedAt).toLocaleString()} · ${start} · ${s.moves} move${s.moves === 1 ? "" : "s"}`),
      ),
    );
  }
  if (!state.studies.length) items.push(el("li", { class: "empty" }, "No analysis boards yet. Start one to play through ideas and discuss them with the coach."));
  ul.replaceChildren(...items);
}

async function openStudy(id: string, ply?: number) {
  let s: Study;
  try {
    s = await api<Study>(`/api/studies/${encodeURIComponent(id)}`);
  } catch (e) {
    status(`Could not open the board: ${(e as Error).message}`);
    return;
  }
  await loadChat(`study:${id}`);
  setMode("study");
  state.study = s;
  state.game = null;
  state.analysis = null;
  state.analysing = null;
  state.userColor = null;
  state.returnToReport = null;
  state.variation = null;
  state.live = null;
  state.startFen = s.startFen;
  state.plies = playLine(s.startFen, s.moves);
  state.ply = Math.min(ply ?? state.plies.length, state.plies.length);
  state.orientation = s.orientation;
  lastBoardFen = null;
  setDrawer(false);
  renderGameList();
  update();
  renderChat();
}

// Saves run one after another, so a slow request can't overwrite a newer main line.
let studySaves: Promise<unknown> = Promise.resolve();

function patchStudy(patch: Partial<Pick<Study, "title" | "notes" | "moves" | "orientation">>) {
  const s = state.study;
  if (!s) return;
  Object.assign(s, patch);
  const item = state.studies.find((x) => x.id === s.id);
  if (item) {
    if (patch.title) item.title = patch.title;
    if (patch.moves) item.moves = patch.moves.length;
    item.updatedAt = new Date().toISOString();
  }
  studySaves = studySaves
    .then(() => api(`/api/studies/${encodeURIComponent(s.id)}`, { method: "PUT", body: JSON.stringify(patch) }))
    .catch((e) => status(`Could not save the board: ${(e as Error).message}`));
}

function saveStudyMoves() {
  patchStudy({ moves: state.plies.map((p) => p.san) });
}

function flipBoard() {
  state.orientation = state.orientation === "white" ? "black" : "white";
  if (state.study) patchStudy({ orientation: state.orientation });
  update();
}

function renderStudyHead() {
  const head = $("#game-head");
  const e = state.editor;
  if (e) {
    head.replaceChildren(el("span", {}, el("strong", {}, "Set up a position"), el("span", { class: "muted small" }, `  ${e.title || "new analysis board"}`)));
    return;
  }
  const s = state.study;
  if (!s) return head.replaceChildren();
  const from = s.from;
  head.replaceChildren(
    el(
      "span",
      {},
      el("strong", {}, s.title),
      el("button", { class: "small back", style: "margin-left:8px", onClick: renameStudy, title: "Rename this board" }, "Rename"),
      el("button", { class: "small back", onClick: deleteStudy, title: "Delete this board and its chat" }, "Delete"),
    ),
    el(
      "span",
      { class: "muted small" },
      "Analysis board",
      from ? " · " : "",
      from ? el("a", { href: "#", onClick: (ev: Event) => (ev.preventDefault(), openGame(from.gameId, from.ply)) }, `from your game, after ${from.label}`) : "",
    ),
  );
}

function renameStudy() {
  const s = state.study;
  if (!s) return;
  const t = prompt("Name of this analysis board", s.title)?.trim();
  if (!t) return;
  patchStudy({ title: t });
  renderStudyHead();
  renderGameList();
}

async function deleteStudy() {
  const s = state.study;
  if (!s || !confirm(`Delete the analysis board "${s.title}" and its coach chat?`)) return;
  try {
    await api(`/api/studies/${encodeURIComponent(s.id)}`, { method: "DELETE" });
  } catch (e) {
    status(`Could not delete the board: ${(e as Error).message}`);
    return;
  }
  state.chats.delete(`study:${s.id}`);
  state.studies = state.studies.filter((x) => x.id !== s.id);
  history.replaceState(null, "", location.pathname);
  setMode("game");
  state.game = null;
  state.analysis = null;
  state.plies = [];
  state.ply = 0;
  state.startFen = new Chess().fen();
  update();
  renderChat();
  showListTab("studies");
  setDrawer(true);
}

function studyPgn(s: Study): string {
  const chess = new Chess(s.startFen);
  for (const p of state.plies) chess.move(p.san);
  chess.setHeader("Event", s.title);
  return chess.pgn();
}

let notesTimer: ReturnType<typeof setTimeout> | undefined;

function renderStudySummary() {
  const box = $("#summary");
  const s = state.study;
  if (!s) return box.replaceChildren();
  // Keep the textarea while the user types in it (the summary re-renders on every move).
  const existing = box.querySelector<HTMLTextAreaElement>("textarea.study-notes");
  if (existing && existing.dataset.study === s.id && document.activeElement === existing) return;
  const notes = el("textarea", {
    class: "study-notes",
    rows: 3,
    "data-study": s.id,
    placeholder: "What do you want to look at here? The coach sees these notes when a new conversation starts.",
  });
  notes.value = s.notes;
  notes.addEventListener("input", () => {
    clearTimeout(notesTimer);
    const id = s.id;
    notesTimer = setTimeout(() => state.study?.id === id && patchStudy({ notes: notes.value }), 500);
  });
  const copy = (label: string, text: () => string) =>
    el(
      "button",
      {
        class: "small",
        onClick: async (ev: Event) => {
          const b = ev.currentTarget as HTMLButtonElement;
          await navigator.clipboard.writeText(text());
          b.textContent = "Copied ✓";
          setTimeout(() => (b.textContent = label), 1200);
        },
      },
      label,
    );
  box.replaceChildren(
    el("div", { class: "muted small" }, "Notes for the coach"),
    notes,
    el("div", { class: "study-tools" }, copy("Copy FEN", currentFen), copy("Copy PGN", () => studyPgn(s))),
  );
}

function renderStudyMoveInfo() {
  const box = $("#move-info");
  const parts: (Node | string)[] = [];
  if (state.variation) parts.push(el("span", { class: "muted small" }, "Side line. “Make main line” keeps it, or go back to the main line. Ask the coach about it any time."));
  else if (!state.plies.length) parts.push(el("span", { class: "muted small" }, "Drag a piece to play the first move. Stockfish evaluates every position; the coach can discuss any of them."));
  else if (state.ply < state.plies.length)
    parts.push(
      el("span", { class: "muted small" }, "A different move here starts a side line.  "),
      el("button", { class: "small", onClick: truncateStudy, title: "Delete the main line after this position" }, "Delete moves after this"),
    );
  else parts.push(el("span", { class: "muted small" }, "Moves you play here extend the main line. Use ← → to step through it."));
  box.replaceChildren(...parts);
}

function truncateStudy() {
  if (!state.study || state.variation) return;
  state.plies = state.plies.slice(0, state.ply);
  saveStudyMoves();
  update();
}

// ---- creating ----

function openStudyDialog() {
  const d = $("#dlg-study") as HTMLDialogElement;
  const f = $("#study-form") as HTMLFormElement;
  f.reset();
  $("#study-error").textContent = "";
  $("#study-fen-row").hidden = true;
  d.showModal();
}

function readStudyForm() {
  const f = $("#study-form") as HTMLFormElement;
  const get = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).value.trim();
  const start = (f.querySelector<HTMLInputElement>('input[name="start"]:checked')?.value ?? "standard") as "standard" | "setup" | "fen";
  return { title: get("title"), notes: get("notes"), orientation: (get("orientation") || null) as Color | null, start, fen: get("fen") };
}

async function submitStudyDialog() {
  const f = readStudyForm();
  if (f.start === "setup") {
    ($("#dlg-study") as HTMLDialogElement).close();
    startEditor(f.title, f.notes, f.orientation);
    return;
  }
  if (f.start === "fen" && !f.fen) {
    $("#study-error").textContent = "Paste a FEN, or pick another start.";
    return;
  }
  try {
    const s = await api<Study>("/api/studies", {
      method: "POST",
      body: JSON.stringify({ title: f.title, notes: f.notes, orientation: f.orientation, startFen: f.start === "fen" ? f.fen : undefined }),
    });
    ($("#dlg-study") as HTMLDialogElement).close();
    state.studies.unshift({ ...s, moves: s.moves.length });
    await openStudy(s.id);
  } catch (e) {
    $("#study-error").textContent = (e as Error).message;
  }
}

/** Game view: copy the moves up to the position on the board into a new analysis board. */
async function analyseFromHere() {
  const g = state.game;
  if (!g || state.mode !== "game") return;
  const v = state.variation;
  const base = v ? v.fromPly : state.ply;
  const moves = [...state.plies.slice(0, base), ...(v ? v.moves.slice(0, v.idx) : [])];
  const last = moves.length ? labelFrom(moves.length > 1 ? moves.at(-2)!.fen : state.startFen, moves.at(-1)!.san) : "the start";
  // moveLabel only knows the game's plies; a side-line label is built from its own FEN.
  const label = v && v.idx > 0 ? `${moveLabel(base + 1, v.moves[0]!.san)}${v.idx > 1 ? ` … ${v.moves[v.idx - 1]!.san}` : ""}` : last;
  try {
    const s = await api<Study>("/api/studies", {
      method: "POST",
      body: JSON.stringify({
        title: `${g.white.name} – ${g.black.name}, ${moves.length ? `after ${label}` : "start"}`,
        startFen: state.startFen,
        moves: moves.map((m) => m.san),
        orientation: state.orientation,
        from: { gameId: g.id, ply: base, label },
      }),
    });
    state.studies.unshift({ ...s, moves: s.moves.length });
    await openStudy(s.id);
  } catch (e) {
    status(`Could not create the board: ${(e as Error).message}`);
  }
}

// ---- position editor ----

const START_BOARD = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";
const ROLES: PieceRole[] = ["king", "queen", "rook", "bishop", "knight", "pawn"];
const CASTLE_SQ = { K: ["e1", "h1", "K", "R"], Q: ["e1", "a1", "K", "R"], k: ["e8", "h8", "k", "r"], q: ["e8", "a8", "k", "r"] } as const;

/** Piece letter on a square of a FEN placement ("" if empty). */
function pieceAt(board: string, sq: string): string {
  const rank = board.split("/")[8 - Number(sq[1])] ?? "";
  let file = 0;
  const target = sq.charCodeAt(0) - 97;
  for (const ch of rank) {
    if (/\d/.test(ch)) file += Number(ch);
    else {
      if (file === target) return ch;
      file++;
    }
    if (file > target) return "";
  }
  return "";
}

function castlingAllowed(e: Editor, c: keyof Editor["castling"]) {
  const [k, r, kp, rp] = CASTLE_SQ[c];
  return pieceAt(e.board, k) === kp && pieceAt(e.board, r) === rp;
}

function editorFen(e: Editor): string {
  const castle = (["K", "Q", "k", "q"] as const).filter((c) => e.castling[c] && castlingAllowed(e, c)).join("");
  return `${e.board} ${e.turn} ${castle || "-"} - 0 1`;
}

function startEditor(title: string, notes: string, orientation: Color | null) {
  setMode("study");
  state.study = null;
  state.game = null;
  state.analysis = null;
  state.variation = null;
  state.live = null;
  state.editor = { board: START_BOARD, turn: "w", castling: { K: true, Q: true, k: true, q: true }, tool: null, title, notes, orientation, error: null };
  state.orientation = orientation ?? "white";
  setDrawer(false);
  history.replaceState(null, "", location.pathname);
  renderGameList();
  update();
  renderChat();
}

function renderEditorBoard() {
  const e = state.editor!;
  lastBoardFen = null;
  cg.set({ animation: { enabled: false } });
  cg.set({
    fen: e.board,
    orientation: state.orientation,
    turnColor: e.turn === "w" ? "white" : "black",
    lastMove: undefined,
    check: false,
    movable: { free: true, color: "both", showDests: false },
    draggable: { enabled: e.tool === null, deleteOnDropOff: true },
    drawable: { autoShapes: [] },
  });
  cg.selectSquare(null);
}

let editorCheckReq = 0;
async function checkEditor() {
  const e = state.editor;
  if (!e) return;
  const req = ++editorCheckReq;
  try {
    const r = await api<{ error: string | null }>("/api/position/check", { method: "POST", body: JSON.stringify({ fen: editorFen(e) }) });
    if (req !== editorCheckReq || state.editor !== e) return;
    e.error = r.error?.replace(/^Invalid FEN: /, "") ?? null;
  } catch (err) {
    e.error = (err as Error).message;
  }
  renderEditorPanel();
}

/** The board changed (piece dragged, dropped from the palette or off the board). */
function onEditorChange() {
  const e = state.editor;
  if (!e) return;
  e.board = cg.getFen();
  renderEditorPanel();
  checkEditor();
}

function onEditorSelect(key: Key) {
  const e = state.editor;
  if (!e || !e.tool) return;
  const t = e.tool;
  const current = cg.state.pieces.get(key);
  // Clicking a square that already holds the chosen piece removes it again.
  const same = t !== "delete" && current?.role === t.role && current?.color === t.color;
  cg.setPieces(new Map([[key, t === "delete" || same ? undefined : { role: t.role, color: t.color }]]));
  cg.selectSquare(null);
  onEditorChange();
}

function setEditorTool(tool: Editor["tool"]) {
  const e = state.editor;
  if (!e) return;
  e.tool = tool;
  cg.set({ draggable: { enabled: tool === null } });
  renderEditorPanel();
}

function loadEditorFen(fen: string) {
  const e = state.editor;
  if (!e) return;
  const [board, turn, castling] = fen.trim().split(/\s+/);
  if (!board || board.split("/").length !== 8) {
    e.error = "That FEN does not have 8 ranks.";
    return renderEditorPanel();
  }
  e.board = board;
  e.turn = turn === "b" ? "b" : "w";
  const c = castling ?? "-";
  e.castling = { K: c.includes("K"), Q: c.includes("Q"), k: c.includes("k"), q: c.includes("q") };
  renderEditorBoard();
  renderEditorPanel();
  checkEditor();
}

function renderEditorPanel() {
  const e = state.editor;
  const panel = $("#editor-panel");
  panel.hidden = !e;
  if (!e) return;
  const pieceBtn = (color: Color, role: PieceRole) => {
    const active = typeof e.tool === "object" && e.tool?.role === role && e.tool.color === color;
    const piece = document.createElement("piece");
    piece.className = `${role} ${color}`;
    const b = el("div", { class: "pc cg-wrap" + (active ? " active" : ""), title: `${color} ${role}: drag onto the board, or click it and then click squares` }, piece);
    const start = (ev: MouseEvent | TouchEvent) => {
      ev.preventDefault();
      setEditorTool({ role, color });
      cg.dragNewPiece({ role, color }, ev as any, true);
    };
    b.addEventListener("mousedown", start);
    b.addEventListener("touchstart", start, { passive: false });
    return b;
  };
  const tool = (label: string, title: string, value: Editor["tool"], active: boolean) =>
    el("button", { class: "small tool" + (active ? " active" : ""), title, onClick: () => setEditorTool(value) }, label);
  const castleBox = (c: keyof Editor["castling"], label: string) => {
    const ok = castlingAllowed(e, c);
    const box = el("input", { type: "checkbox", disabled: !ok });
    box.checked = ok && e.castling[c];
    box.addEventListener("change", () => {
      e.castling[c] = box.checked;
      renderEditorPanel();
      checkEditor();
    });
    return el("label", { class: ok ? "" : "muted" }, box, label);
  };
  const turnSel = el("select", {}, el("option", { value: "w" }, "White to move"), el("option", { value: "b" }, "Black to move"));
  turnSel.value = e.turn;
  turnSel.addEventListener("change", () => {
    e.turn = turnSel.value as "w" | "b";
    checkEditor();
  });
  const fenInput = el("input", { class: "fen", spellcheck: "false", title: "Edit or paste a FEN, then press Enter" });
  fenInput.value = editorFen(e);
  fenInput.addEventListener("change", () => loadEditorFen(fenInput.value));
  const reset = (board: string, castle: boolean) => {
    e.board = board;
    e.castling = { K: castle, Q: castle, k: castle, q: castle };
    renderEditorBoard();
    renderEditorPanel();
    checkEditor();
  };
  panel.replaceChildren(
    el(
      "div",
      { class: "palette" },
      tool("✋ Move", "Drag pieces around; drag one off the board to remove it", null, e.tool === null),
      ...ROLES.map((r) => pieceBtn("white", r)),
      tool("🗑 Remove", "Click pieces on the board to remove them", "delete", e.tool === "delete"),
    ),
    el("div", { class: "palette" }, el("span", { style: "width:72px" }), ...ROLES.map((r) => pieceBtn("black", r))),
    el(
      "div",
      { class: "editor-row" },
      turnSel,
      el("span", { class: "muted" }, "Castling:"),
      castleBox("K", "⚪ O-O"),
      castleBox("Q", "⚪ O-O-O"),
      castleBox("k", "⚫ O-O"),
      castleBox("q", "⚫ O-O-O"),
    ),
    el(
      "div",
      { class: "editor-row" },
      el("button", { class: "small", onClick: () => reset(START_BOARD, true) }, "Starting position"),
      el("button", { class: "small", onClick: () => reset("4k3/8/8/8/8/8/8/4K3", false) }, "Kings only"),
      el("button", { class: "small", onClick: () => reset("8/8/8/8/8/8/8/8", false) }, "Clear"),
      el("button", { class: "small", onClick: () => ((state.orientation = state.orientation === "white" ? "black" : "white"), renderEditorBoard()) }, "⇅ Flip"),
    ),
    el("div", { class: "editor-row" }, fenInput),
    e.error ? el("div", { class: "c-blunder small" }, e.error) : "",
    el(
      "div",
      { class: "editor-row" },
      el("span", { class: "spacer" }),
      el("button", { onClick: cancelEditor }, "Cancel"),
      el("button", { class: "primary", onClick: finishEditor, disabled: !!e.error }, "Start analysis"),
    ),
  );
}

function cancelEditor() {
  state.editor = null;
  setMode("game");
  state.startFen = new Chess().fen();
  state.plies = [];
  state.ply = 0;
  update();
  renderChat();
  setDrawer(true);
}

async function finishEditor() {
  const e = state.editor;
  if (!e) return;
  try {
    const s = await api<Study>("/api/studies", {
      method: "POST",
      body: JSON.stringify({ title: e.title, notes: e.notes, orientation: e.orientation ?? state.orientation, startFen: editorFen(e) }),
    });
    state.editor = null;
    state.studies.unshift({ ...s, moves: 0 });
    await openStudy(s.id);
  } catch (err) {
    e.error = (err as Error).message;
    renderEditorPanel();
  }
}

// ---------------- dialogs ----------------

function openSettings() {
  const f = $("#settings-form") as HTMLFormElement;
  const cfg = state.config!;
  (f.elements.namedItem("lichessUser") as HTMLInputElement).value = cfg.lichessUser;
  (f.elements.namedItem("chesscomUser") as HTMLInputElement).value = cfg.chesscomUser;
  (f.elements.namedItem("depth") as HTMLInputElement).value = String(cfg.depth);
  (f.elements.namedItem("batchDepth") as HTMLInputElement).value = String(cfg.batchDepth);
  (f.elements.namedItem("claudeModel") as HTMLInputElement).value = cfg.claudeModel;
  const token = f.elements.namedItem("lichessToken") as HTMLInputElement;
  token.value = "";
  token.placeholder = cfg.lichessTokenSet ? "set (leave empty to keep, - to remove)" : "not set";
  ($("#dlg-settings") as HTMLDialogElement).showModal();
}

async function saveSettings() {
  const f = $("#settings-form") as HTMLFormElement;
  const get = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).value.trim();
  state.config = await api<Config>("/api/config", {
    method: "PUT",
    body: JSON.stringify({ lichessUser: get("lichessUser"), chesscomUser: get("chesscomUser"), depth: Number(get("depth")), batchDepth: Number(get("batchDepth")), claudeModel: get("claudeModel"), lichessToken: get("lichessToken") }),
  });
  await loadGames(); // user colours may have changed
}

async function fetchGames() {
  const btn = $("#btn-refresh") as HTMLButtonElement;
  btn.disabled = true;
  status("Fetching games…");
  try {
    const r = await api<{ added: number; fetched: number; errors: string[] }>("/api/games/refresh", { method: "POST" });
    status(r.errors.length ? r.errors.join(" · ") : `${r.fetched} games fetched, ${r.added} new.`);
    await loadGames();
  } catch (e) {
    status(`Fetch failed: ${(e as Error).message}`);
  } finally {
    btn.disabled = false;
  }
}

async function importPgns() {
  const text = ($("#import-text") as HTMLTextAreaElement).value;
  const files = ($("#import-file") as HTMLInputElement).files;
  const sources = [text, ...(files ? await Promise.all([...files].map((f) => f.text())) : [])].filter((t) => t.trim());
  const pgns = sources.flatMap((s) => s.split(/\n\s*\n(?=\[Event )/)).filter((p) => p.trim());
  let last: Game | null = null;
  const errors: string[] = [];
  for (const pgn of pgns) {
    try {
      last = await api<Game>("/api/games/import", { method: "POST", body: JSON.stringify({ pgn }) });
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  ($("#import-text") as HTMLTextAreaElement).value = "";
  ($("#import-file") as HTMLInputElement).value = "";
  status(errors.length ? errors.join(" · ") : `Imported ${pgns.length} game(s).`);
  await loadGames();
  if (last) openGame(last.id);
}

// ---------------- init ----------------

async function init() {
  cg = Chessground($("#board"), {
    animation: { duration: 150 },
    highlight: { lastMove: true, check: true },
    movable: { free: false, events: { after: onUserMove } },
    premovable: { enabled: false },
    drawable: { enabled: true },
    events: {
      change: () => state.editor && onEditorChange(),
      select: (key) => state.editor && onEditorSelect(key),
    },
  });

  document.querySelectorAll<HTMLButtonElement>("[data-nav]").forEach((b) =>
    b.addEventListener("click", () => {
      const d = b.dataset.nav!;
      if (d === "flip") flipBoard();
      else nav(d as any);
    }),
  );
  document.querySelectorAll<HTMLButtonElement>("#source-tabs button").forEach((b) =>
    b.addEventListener("click", () => showListTab(b.dataset.src!)),
  );
  $("#opt-live").addEventListener("change", update);
  $("#opt-arrows").addEventListener("change", renderBoard);
  $("#btn-refresh").addEventListener("click", fetchGames);
  $("#btn-menu").addEventListener("click", () => setDrawer(!drawerOpen()));
  $("#btn-drawer-close").addEventListener("click", () => setDrawer(false));
  $("#drawer-backdrop").addEventListener("click", () => setDrawer(false));
  $("#btn-settings").addEventListener("click", openSettings);
  $("#btn-import").addEventListener("click", () => ($("#dlg-import") as HTMLDialogElement).showModal());
  $("#dlg-settings").addEventListener("close", () => {
    if (($("#dlg-settings") as HTMLDialogElement).returnValue === "save") saveSettings();
  });
  $("#dlg-import").addEventListener("close", () => {
    if (($("#dlg-import") as HTMLDialogElement).returnValue === "import") importPgns();
  });

  $("#btn-review").addEventListener("click", () =>
    ask("Review this game for me. What decided it, what were my most important mistakes and what should I have done instead, and what should I practise?"),
  );
  $("#btn-explain").addEventListener("click", () =>
    ask(
      state.variation
        ? "Explain the side line currently on the board. Is it better than what was played, and why?"
        : "Explain the last move shown on the board: what was the idea, was it good or bad and why, and what should have been played?",
    ),
  );
  $("#btn-newchat").addEventListener("click", newConversation);
  $("#btn-patterns").addEventListener("click", () => ask(PATTERNS_QUESTION));
  $("#btn-newreport").addEventListener("click", openReportDialog);
  $("#btn-newstudy").addEventListener("click", openStudyDialog);
  $("#btn-analyse-here").addEventListener("click", analyseFromHere);
  $("#btn-assess").addEventListener("click", () => ask(ASSESS_QUESTION));
  $("#study-form").addEventListener("submit", (e) => {
    const submitter = (e as SubmitEvent).submitter as HTMLButtonElement | null;
    if (submitter?.value !== "create") return; // Cancel closes the dialog as usual
    e.preventDefault();
    submitStudyDialog();
  });
  $("#study-form").addEventListener("change", () => {
    $("#study-fen-row").hidden = readStudyForm().start !== "fen";
  });
  const rf = $("#report-form") as HTMLFormElement;
  rf.addEventListener("input", previewReport);
  $("#dlg-report").addEventListener("close", () => {
    if (($("#dlg-report") as HTMLDialogElement).returnValue === "create") createReport(readReportForm());
  });
  const input = $("#chat-input") as HTMLTextAreaElement;
  $("#chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = input.value;
    input.value = "";
    ask(q);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("#chat-form").dispatchEvent(new Event("submit", { cancelable: true }));
    }
  });

  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, dialog")) return;
    if (e.key === "Escape" && drawerOpen()) {
      setDrawer(false);
      e.preventDefault();
      return;
    }
    if (e.key === "g") {
      setDrawer(!drawerOpen());
      e.preventDefault();
      return;
    }
    if (e.key === "n" && !state.editor) {
      openStudyDialog();
      e.preventDefault();
      return;
    }
    if (drawerOpen() || state.mode === "report" || state.editor) return;
    if (e.key === "ArrowLeft") nav("prev");
    else if (e.key === "ArrowRight") nav("next");
    else if (e.key === "ArrowUp" || e.key === "Home") nav("start");
    else if (e.key === "ArrowDown" || e.key === "End") nav("end");
    else if (e.key === "f") flipBoard();
    else if (e.key === "Escape") exitVariation();
    else return;
    e.preventDefault();
  });

  const st = await api<{ config: Config; engine: string | null; engineError: string | null; claude: boolean }>("/api/state");
  state.config = st.config;
  const notes = [st.engine ? `Engine: ${st.engine}` : `⚠ Stockfish not available: ${st.engineError}`];
  if (!st.claude) notes.push("⚠ `claude` CLI not found: the coach won't work");
  status(notes.join(" · "));

  await Promise.all([loadGames(), loadReports(), loadStudies()]);
  update();
  renderChat();
  const [hashId, hashPly] = location.hash.slice(1).split("@");
  const fromHash = decodeURIComponent(hashId ?? "");
  if (fromHash.startsWith("report:") && state.reports.some((r) => r.id === fromHash.slice(7))) openReport(fromHash.slice(7));
  else if (fromHash.startsWith("study:") && state.studies.some((s) => s.id === fromHash.slice(6))) openStudy(fromHash.slice(6), Number(hashPly) || 0);
  else if (fromHash && state.games.some((g) => g.id === fromHash)) openGame(fromHash, Number(hashPly) || 0);
  else if (!st.config.lichessUser && !st.config.chesscomUser) openSettings();
  else setDrawer(true); // nothing open yet: show the games
}

init();
