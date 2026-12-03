// Full-game review: run Stockfish over every position and classify each move.
// Classification and accuracy follow Lichess' published formulas (win% based).

import { join } from "node:path";
import { Chess } from "chess.js";
import { ANALYSIS_DIR, ensureDataDirs, loadConfig } from "./config.ts";
import { getEngine, type EngineLine, type Score } from "./engine.ts";
import type { Game } from "./games.ts";

export type Classification = "best" | "excellent" | "good" | "inaccuracy" | "mistake" | "blunder" | "forced";
export type Phase = "opening" | "middlegame" | "endgame";

export interface MoveAnalysis {
  ply: number; // 1 = White's first move
  moveNumber: number;
  color: "w" | "b";
  san: string;
  uci: string;
  fenBefore: string;
  fenAfter: string;
  clock?: string;
  phase: Phase;
  evalBefore: Score; // White POV, engine eval of fenBefore (with best play)
  evalAfter: Score; // White POV, engine eval of fenAfter
  winBefore: number; // White win% 0..100
  winAfter: number;
  /** Win% lost by the mover (>= 0). */
  winLoss: number;
  accuracy: number; // 0..100
  classification: Classification;
  /** Engine's preferred move in fenBefore. */
  best: { san: string; uci: string; line: string[] } | null;
  /** Engine's best continuation after the move that was played (the "refutation" for bad moves). */
  lineAfter: string[];
  tags: string[];
}

export interface SideSummary {
  accuracy: number;
  acpl: number; // average centipawn loss
  inaccuracies: number;
  mistakes: number;
  blunders: number;
}

export interface GameAnalysis {
  gameId: string;
  engine: string;
  depth: number;
  createdAt: string;
  startFen: string;
  moves: MoveAnalysis[];
  summary: { white: SideSummary; black: SideSummary };
  /** Plies of the most important moments, most costly first. */
  keyMoments: number[];
}

// ---------- scoring helpers ----------

const MATE_CP = 10_000;

/** +1 if White is mating, -1 if Black is mating, 0 if no forced mate. */
export function mateSide(s: Score): 1 | -1 | 0 {
  if (s.mate === undefined) return 0;
  if (s.mate === 0) return s.winner === "w" ? 1 : s.winner === "b" ? -1 : 0;
  return s.mate > 0 ? 1 : -1;
}

export function scoreToCp(s: Score): number {
  if (s.mate !== undefined) return mateSide(s) * (MATE_CP - Math.abs(s.mate));
  return s.cp;
}

/** White win% (Lichess model). */
export function winPct(s: Score): number {
  if (s.mate !== undefined) return 50 + 50 * mateSide(s);
  const cp = Math.max(-1000, Math.min(1000, s.cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

export function formatScore(s: Score): string {
  if (s.mate !== undefined) return s.mate === 0 ? "#" : `#${s.mate}`;
  const v = s.cp / 100;
  return (v > 0 ? "+" : "") + v.toFixed(2);
}

function moveAccuracy(winLoss: number): number {
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * winLoss) - 3.1669));
}

/** Convert a UCI line to SAN, stopping at the first illegal move. */
export function uciLineToSan(fen: string, uci: string[], maxPlies = 12): string[] {
  const chess = new Chess(fen);
  const out: string[] = [];
  for (const m of uci.slice(0, maxPlies)) {
    try {
      const mv = chess.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
      out.push(mv.san);
    } catch {
      break;
    }
  }
  return out;
}

function phaseOf(fen: string, ply: number): Phase {
  const board = fen.split(" ")[0]!;
  const values: Record<string, number> = { q: 9, r: 5, b: 3, n: 3 };
  let nonPawn = 0;
  let minorMajorCount = 0;
  for (const ch of board.toLowerCase()) {
    if (values[ch]) {
      nonPawn += values[ch]!;
      minorMajorCount++;
    }
  }
  if (nonPawn <= 26 || minorMajorCount <= 6) return "endgame";
  if (ply <= 20 && minorMajorCount >= 12) return "opening";
  return "middlegame";
}

/** Score for a position where the game is already over (no engine search needed). */
function terminalScore(chess: Chess): Score | null {
  if (chess.isCheckmate()) return { mate: 0, winner: chess.turn() === "w" ? "b" : "w" };
  if (chess.isGameOver()) return { cp: 0 };
  return null;
}

// ---------- persistence ----------

function analysisPath(gameId: string) {
  return join(ANALYSIS_DIR, gameId.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json");
}

export async function loadAnalysis(gameId: string): Promise<GameAnalysis | null> {
  const f = Bun.file(analysisPath(gameId));
  return (await f.exists()) ? await f.json() : null;
}

async function saveAnalysis(a: GameAnalysis) {
  await ensureDataDirs();
  await Bun.write(analysisPath(a.gameId), JSON.stringify(a));
}

// ---------- the review itself ----------

export type Progress = (done: number, total: number) => void;

const inFlight = new Map<string, { promise: Promise<GameAnalysis>; listeners: Set<Progress> }>();

/** Return the cached review, or run one (deduplicated if already running in this process). */
export async function getOrAnalyse(game: Game, onProgress?: Progress, opts: { force?: boolean; depth?: number } = {}): Promise<GameAnalysis> {
  if (!opts.force) {
    const cached = await loadAnalysis(game.id);
    if (cached) return cached;
  }
  let job = inFlight.get(game.id);
  if (!job) {
    const listeners = new Set<Progress>();
    const promise = analyseGame(game, (d, t) => listeners.forEach((l) => l(d, t)), opts.depth).finally(() => inFlight.delete(game.id));
    job = { promise, listeners };
    inFlight.set(game.id, job);
  }
  if (onProgress) job.listeners.add(onProgress);
  try {
    return await job.promise;
  } finally {
    if (onProgress) job.listeners.delete(onProgress);
  }
}

export function parseGame(pgn: string) {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const history = chess.history({ verbose: true });
  const clocks = new Map<string, string>();
  for (const { fen, comment } of chess.getComments()) {
    const m = comment?.match(/\[%clk\s+([\d:.]+)\]/);
    if (m) clocks.set(fen, m[1]!);
  }
  const startFen = history[0]?.before ?? chess.fen();
  return { history, clocks, startFen };
}

async function analyseGame(game: Game, onProgress: Progress, depthOverride?: number): Promise<GameAnalysis> {
  const cfg = await loadConfig();
  const depth = depthOverride ?? cfg.depth;
  const engine = await getEngine("batch");
  const { history, clocks, startFen } = parseGame(game.pgn);

  const fens = [startFen, ...history.map((m) => m.after)];
  const evals: { score: Score; line: EngineLine | null }[] = [];
  await engine.newGame();
  for (let i = 0; i < fens.length; i++) {
    const fen = fens[i]!;
    const terminal = terminalScore(new Chess(fen));
    if (terminal) {
      evals.push({ score: terminal, line: null });
    } else {
      const [line] = await engine.analyse(fen, { depth, movetime: cfg.maxMsPerPosition });
      evals.push({ score: line?.score ?? { cp: 0 }, line: line ?? null });
    }
    onProgress(i + 1, fens.length);
  }

  const moves: MoveAnalysis[] = history.map((m, i) => {
    const before = evals[i]!;
    const after = evals[i + 1]!;
    const sign = m.color === "w" ? 1 : -1;
    const winBefore = winPct(before.score);
    const winAfter = winPct(after.score);
    const uci = m.lan;
    const bestUci = before.line?.pv[0];
    const isBest = bestUci === uci;
    // A move can't lose win% if it *is* the engine move (search noise otherwise).
    const winLoss = isBest ? 0 : Math.max(0, sign * (winBefore - winAfter));
    const legalCount = new Chess(m.before).moves().length;

    const tags: string[] = [];
    const mateBefore = mateSide(before.score) === sign;
    const mateAfter = mateSide(after.score) === sign;
    if (mateBefore && !mateAfter) tags.push("missed-mate");
    if (mateSide(after.score) === -sign && mateSide(before.score) !== -sign) tags.push("allows-mate");
    if (m.captured) tags.push("capture");
    if (m.san.includes("+")) tags.push("check");
    if (m.san.includes("#")) tags.push("checkmate");

    let classification: Classification;
    if (legalCount === 1) classification = "forced";
    else if (winLoss >= 15 || tags.includes("allows-mate")) classification = "blunder";
    else if (winLoss >= 10 || tags.includes("missed-mate")) classification = "mistake";
    else if (winLoss >= 5) classification = "inaccuracy";
    else if (isBest) classification = "best";
    else if (winLoss < 2) classification = "excellent";
    else classification = "good";

    const bestLine = before.line ? uciLineToSan(m.before, before.line.pv) : [];
    return {
      ply: i + 1,
      moveNumber: Number(m.before.split(" ")[5]),
      color: m.color,
      san: m.san,
      uci,
      fenBefore: m.before,
      fenAfter: m.after,
      clock: clocks.get(m.after),
      phase: phaseOf(m.before, i + 1),
      evalBefore: before.score,
      evalAfter: after.score,
      winBefore: round1(winBefore),
      winAfter: round1(winAfter),
      winLoss: round1(winLoss),
      accuracy: round1(moveAccuracy(winLoss)),
      classification,
      best: bestUci && bestLine.length ? { san: bestLine[0]!, uci: bestUci, line: bestLine } : null,
      lineAfter: after.line ? uciLineToSan(m.after, after.line.pv) : [],
      tags,
    };
  });

  const analysis: GameAnalysis = {
    gameId: game.id,
    engine: engine.name,
    depth,
    createdAt: new Date().toISOString(),
    startFen,
    moves,
    summary: { white: summarise(moves, "w"), black: summarise(moves, "b") },
    keyMoments: moves
      .filter((m) => ["inaccuracy", "mistake", "blunder"].includes(m.classification) || m.tags.includes("missed-mate"))
      .sort((a, b) => b.winLoss - a.winLoss)
      .slice(0, 10)
      .map((m) => m.ply),
  };
  await saveAnalysis(analysis);
  return analysis;
}

function round1(n: number) {
  return Math.round(n * 10) / 10;
}

function summarise(moves: MoveAnalysis[], color: "w" | "b"): SideSummary {
  const mine = moves.filter((m) => m.color === color);
  const accs = mine.map((m) => m.accuracy);
  // Lichess blends the arithmetic and harmonic means so a few disasters weigh more than a plain average.
  const mean = accs.reduce((a, b) => a + b, 0) / (accs.length || 1);
  const harmonic = accs.length / accs.reduce((a, b) => a + 1 / Math.max(b, 1), 0) || 0;
  const sign = color === "w" ? 1 : -1;
  const cpLoss = mine.map((m) => {
    const b = Math.max(-1000, Math.min(1000, scoreToCp(m.evalBefore)));
    const a = Math.max(-1000, Math.min(1000, scoreToCp(m.evalAfter)));
    return Math.max(0, sign * (b - a));
  });
  return {
    accuracy: round1(accs.length ? (mean + harmonic) / 2 : 0),
    acpl: Math.round(cpLoss.reduce((a, b) => a + b, 0) / (cpLoss.length || 1)),
    inaccuracies: mine.filter((m) => m.classification === "inaccuracy").length,
    mistakes: mine.filter((m) => m.classification === "mistake").length,
    blunders: mine.filter((m) => m.classification === "blunder").length,
  };
}

// ---------- single positions ----------

export interface PositionLine {
  score: Score;
  scoreText: string;
  depth: number;
  san: string[];
  uci: string[];
}

export async function analysePosition(
  fen: string,
  opts: { depth?: number; movetime?: number; multipv?: number; purpose?: "batch" | "interactive" } = {},
): Promise<PositionLine[]> {
  const chess = new Chess(fen); // throws on invalid FEN
  const terminal = terminalScore(chess);
  if (terminal) return [];
  const engine = await getEngine(opts.purpose ?? "interactive");
  const lines = await engine.analyse(fen, { depth: opts.depth ?? 20, movetime: opts.movetime ?? 8000, multipv: opts.multipv ?? 3 });
  return lines.map((l) => ({ score: l.score, scoreText: formatScore(l.score), depth: l.depth, uci: l.pv, san: uciLineToSan(fen, l.pv) }));
}
