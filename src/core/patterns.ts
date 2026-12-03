// Patterns across many games, from the user's side only: where their win chances go, what kind of
// mistakes they make, whether they punish the opponent's errors, convert wins, cope with the clock.
// Everything here is computed from stored analyses (no engine calls), so it is cheap to recompute.

import { Chess } from "chess.js";
import type { GameAnalysis, MoveAnalysis, Phase } from "./analysis.ts";
import type { Game } from "./games.ts";
import { moveDetail, moveLabel } from "./report.ts";

type Color = "white" | "black";
type Outcome = "win" | "loss" | "draw";

export interface Example {
  gameId: string;
  ply: number;
  /** e.g. "23...Nf5" */
  move: string;
  best?: string;
  winLoss: number;
  phase: Phase;
  clock?: string;
  opponent: string;
  date: string;
  /** Extra context, e.g. the opponent's mistake that went unpunished. */
  note?: string;
}

export interface GameRow {
  id: string;
  date: string;
  color: Color;
  result: Outcome;
  opponent: string;
  opponentRating?: number;
  myRating?: number;
  opening?: string;
  speed?: string;
  accuracy: number;
  inaccuracies: number;
  mistakes: number;
  blunders: number;
}

export type MistakeType = "allows-mate" | "missed-mate" | "dropped-material" | "missed-material" | "positional";

export const MISTAKE_LABELS: Record<MistakeType, string> = {
  "allows-mate": "Allowed a forced mate",
  "missed-mate": "Missed a forced mate",
  "dropped-material": "Dropped material (hanging piece or tactic against you)",
  "missed-material": "Missed a tactic that won material",
  positional: "Positional / no immediate tactic",
};

export interface PatternStats {
  /** Newest first. */
  games: GameRow[];
  totals: {
    games: number;
    wins: number;
    draws: number;
    losses: number;
    moves: number;
    accuracy: number;
    accuracyWhite: number | null;
    accuracyBlack: number | null;
    inaccuraciesPerGame: number;
    mistakesPerGame: number;
    blundersPerGame: number;
  };
  phases: Record<Phase, { moves: number; inaccuracies: number; mistakes: number; blunders: number; winLost: number; perMove: number }>;
  /** Mistakes and blunders by kind (each counted once, most severe kind first), with examples (costliest first). */
  mistakeTypes: { type: MistakeType; label: string; count: number; examples: Example[] }[];
  /** Opponent mistakes/blunders and whether the user's reply kept the gain. */
  punish: { chances: number; taken: number; missed: Example[] };
  conversion: {
    /** Games where the user reached a clearly winning position. */
    winning: number;
    converted: number;
    spoiled: (Example & { peak: number; result: Outcome })[];
    /** Games where the user was clearly lost. */
    losing: number;
    saved: number;
  };
  time: {
    movesWithClock: number;
    lowTimeMoves: number;
    lowTimeErrors: number;
    normalErrors: number;
    /** Mistakes + blunders per move, with little vs enough time left. */
    errorRateLow: number | null;
    errorRateNormal: number | null;
  };
  openings: { name: string; color: Color; games: number; wins: number; draws: number; losses: number; /** User win% after move 12. */ winAt12: number | null }[];
}

export interface PatternInput {
  game: Game;
  analysis: GameAnalysis;
  color: Color;
}

// ---------- helpers ----------

const VAL: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Material of `color` minus the opponent's. */
function balance(chess: Chess, color: "w" | "b"): number {
  let s = 0;
  for (const row of chess.board()) for (const sq of row) if (sq) s += (sq.color === color ? 1 : -1) * VAL[sq.type]!;
  return s;
}

/**
 * Play a SAN line and return the material balance once the position is quiet
 * (at least two plies in and the next move is not a capture), so exchanges are not cut in half.
 */
function balanceAfterLine(fen: string, sans: string[], color: "w" | "b", maxPlies = 8): number {
  const chess = new Chess(fen);
  for (let i = 0; i < Math.min(sans.length, maxPlies); i++) {
    try {
      chess.move(sans[i]!);
    } catch {
      break;
    }
    if (chess.isCheckmate()) return chess.turn() === color ? -100 : 100;
    const next = sans[i + 1];
    if (i >= 1 && (!next || !next.includes("x"))) break;
  }
  return balance(chess, color);
}

function mistakeType(m: MoveAnalysis): MistakeType {
  if (m.tags.includes("allows-mate")) return "allows-mate";
  if (m.tags.includes("missed-mate")) return "missed-mate";
  const base = balance(new Chess(m.fenBefore), m.color);
  const played = balanceAfterLine(m.fenBefore, [m.san, ...m.lineAfter], m.color);
  if (base - played >= 2) return "dropped-material";
  if (m.best) {
    const best = balanceAfterLine(m.fenBefore, m.best.line, m.color);
    if (best - base >= 2 && best - played >= 2) return "missed-material";
  }
  return "positional";
}

function clockSeconds(c: string): number {
  return c.split(":").reduce((acc, p) => acc * 60 + Number(p), 0);
}

function baseSeconds(tc?: string): number | null {
  const m = tc?.match(/^(\d+)(?:\+\d+)?$/);
  return m ? Number(m[1]) : null;
}

/** "Sicilian Defense: Najdorf Variation" / "Slav Defense Exchange Variation 3...cxd5" → "Sicilian Defense" / "Slav Defense". */
export function openingFamily(name?: string): string {
  if (!name) return "Unknown";
  let n = name.split(":")[0]!.replace(/\s+\d+\..*$/, "").trim();
  const m = n.match(/^(.*?\b(?:Defense|Defence|Opening|Gambit|Attack|Game|System))\b/);
  if (m) n = m[1]!;
  return n || "Unknown";
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
/** Win% from `color`'s point of view after a move. */
const myWin = (m: MoveAnalysis, c: "w" | "b") => (c === "w" ? m.winAfter : 100 - m.winAfter);

const WINNING = 85; // ~ +3.5 pawns
const LOSING = 15;
const EXAMPLES = 8;

// ---------- the aggregation ----------

export function computePatterns(rows: PatternInput[]): PatternStats {
  const games: GameRow[] = [];
  const phases = Object.fromEntries(
    (["opening", "middlegame", "endgame"] as Phase[]).map((p) => [p, { moves: 0, inaccuracies: 0, mistakes: 0, blunders: 0, winLost: 0, perMove: 0 }]),
  ) as PatternStats["phases"];
  const types = new Map<MistakeType, Example[]>();
  const punish = { chances: 0, taken: 0, missed: [] as Example[] };
  const conversion: PatternStats["conversion"] = { winning: 0, converted: 0, spoiled: [], losing: 0, saved: 0 };
  const time = { movesWithClock: 0, lowTimeMoves: 0, lowTimeErrors: 0, normalErrors: 0 };
  const openings = new Map<string, PatternStats["openings"][number] & { wins12: number[] }>();
  let moves = 0;

  for (const { game: g, analysis: a, color } of rows) {
    const c = color === "white" ? "w" : "b";
    const me = color === "white" ? g.white : g.black;
    const opp = color === "white" ? g.black : g.white;
    const result: Outcome = g.result === "1/2-1/2" ? "draw" : (g.result === "1-0") === (color === "white") ? "win" : "loss";
    const s = a.summary[color];
    games.push({
      id: g.id,
      date: g.date,
      color,
      result,
      opponent: opp.name,
      opponentRating: opp.rating,
      myRating: me.rating,
      opening: g.opening,
      speed: g.speed,
      accuracy: s.accuracy,
      inaccuracies: s.inaccuracies,
      mistakes: s.mistakes,
      blunders: s.blunders,
    });

    const ex = (m: MoveAnalysis, note?: string): Example => ({
      gameId: g.id,
      ply: m.ply,
      move: moveLabel(m),
      best: m.best && m.best.uci !== m.uci ? m.best.san : undefined,
      winLoss: m.winLoss,
      phase: m.phase,
      clock: m.clock,
      opponent: opp.name,
      date: g.date,
      note,
    });

    const base = baseSeconds(g.timeControl);
    const mine = a.moves.filter((m) => m.color === c);
    moves += mine.length;

    for (const m of mine) {
      const p = phases[m.phase];
      p.moves++;
      p.winLost += m.winLoss;
      const error = m.classification === "mistake" || m.classification === "blunder";
      if (m.classification === "inaccuracy") p.inaccuracies++;
      if (m.classification === "mistake") p.mistakes++;
      if (m.classification === "blunder") p.blunders++;
      if (error) {
        const t = mistakeType(m);
        let list = types.get(t);
        if (!list) types.set(t, (list = []));
        list.push(ex(m));
      }
      if (m.clock && base) {
        time.movesWithClock++;
        const low = clockSeconds(m.clock) < Math.max(15, base * 0.1);
        if (low) time.lowTimeMoves++;
        if (error) low ? time.lowTimeErrors++ : time.normalErrors++;
      }
    }

    // Opponent errors: did the user's very next move keep (most of) the gift?
    for (const o of a.moves) {
      if (o.color === c || o.winLoss < 10 || o.classification === "forced") continue;
      const reply = a.moves[o.ply]; // ply o.ply + 1
      if (!reply) continue;
      punish.chances++;
      if (reply.winLoss >= Math.max(7, o.winLoss * 0.5)) punish.missed.push(ex(reply, `after ${moveLabel(o)} (opponent lost ${Math.round(o.winLoss)}%)`));
      else punish.taken++;
    }

    // Conversion / defence. Ignore the first 10 moves: an early edge says little about converting.
    const curve = a.moves.filter((m) => m.ply > 20);
    if (curve.length) {
      const peakIdx = curve.reduce((bi, m, i) => (myWin(m, c) > myWin(curve[bi]!, c) ? i : bi), 0);
      const peak = myWin(curve[peakIdx]!, c);
      const low = Math.min(...curve.map((m) => myWin(m, c)));
      if (peak >= WINNING) {
        conversion.winning++;
        if (result === "win") conversion.converted++;
        else {
          const after = mine.filter((m) => m.ply > curve[peakIdx]!.ply).sort((x, y) => y.winLoss - x.winLoss)[0];
          if (after) conversion.spoiled.push({ ...ex(after), peak: Math.round(peak), result });
        }
      }
      if (low <= LOSING) {
        conversion.losing++;
        if (result !== "loss") conversion.saved++;
      }
    }

    const fam = openingFamily(g.opening);
    const key = `${fam}|${color}`;
    let o = openings.get(key);
    if (!o) openings.set(key, (o = { name: fam, color, games: 0, wins: 0, draws: 0, losses: 0, winAt12: null, wins12: [] }));
    o.games++;
    if (result === "win") o.wins++;
    else if (result === "draw") o.draws++;
    else o.losses++;
    const at12 = a.moves[Math.min(24, a.moves.length) - 1];
    if (at12) o.wins12.push(myWin(at12, c));
  }

  for (const p of Object.values(phases)) {
    p.perMove = p.moves ? round1(p.winLost / p.moves) : 0;
    p.winLost = Math.round(p.winLost);
  }
  const byCost = (x: Example, y: Example) => y.winLoss - x.winLoss;
  const n = games.length || 1;
  const accOf = (col: Color) => {
    const xs = games.filter((x) => x.color === col).map((x) => x.accuracy);
    return xs.length ? round1(avg(xs)) : null;
  };

  return {
    games,
    totals: {
      games: games.length,
      wins: games.filter((x) => x.result === "win").length,
      draws: games.filter((x) => x.result === "draw").length,
      losses: games.filter((x) => x.result === "loss").length,
      moves,
      accuracy: round1(avg(games.map((x) => x.accuracy))),
      accuracyWhite: accOf("white"),
      accuracyBlack: accOf("black"),
      inaccuraciesPerGame: round1(games.reduce((a, x) => a + x.inaccuracies, 0) / n),
      mistakesPerGame: round1(games.reduce((a, x) => a + x.mistakes, 0) / n),
      blundersPerGame: round1(games.reduce((a, x) => a + x.blunders, 0) / n),
    },
    phases,
    mistakeTypes: [...types.entries()]
      .map(([type, list]) => ({ type, label: MISTAKE_LABELS[type], count: list.length, examples: list.sort(byCost).slice(0, EXAMPLES) }))
      .sort((x, y) => y.count - x.count),
    punish: { ...punish, missed: punish.missed.sort(byCost).slice(0, EXAMPLES) },
    conversion: { ...conversion, spoiled: conversion.spoiled.sort(byCost) },
    time: {
      ...time,
      errorRateLow: time.lowTimeMoves ? round1((100 * time.lowTimeErrors) / time.lowTimeMoves) / 100 : null,
      errorRateNormal: time.movesWithClock - time.lowTimeMoves ? round1((100 * time.normalErrors) / (time.movesWithClock - time.lowTimeMoves)) / 100 : null,
    },
    openings: [...openings.values()]
      .map(({ wins12, ...o }) => ({ ...o, winAt12: wins12.length ? Math.round(avg(wins12)) : null }))
      .sort((x, y) => y.games - x.games),
  };
}

// ---------- text for Claude ----------

const pct = (x: number | null) => (x == null ? "n/a" : `${(x * 100).toFixed(0)}%`);
const exLine = (e: Example) =>
  `${e.gameId} ply ${e.ply}: ${e.move} (−${Math.round(e.winLoss)}% win chance${e.best ? `, best ${e.best}` : ""}; ${e.phase}${e.clock ? `, clock ${e.clock}` : ""}${e.note ? `; ${e.note}` : ""})`;

export function patternsText(s: PatternStats, opts: { details?: { analysis: GameAnalysis; example: Example }[] } = {}): string {
  const t = s.totals;
  const out = [
    `PATTERN REPORT over the user's ${t.games} games (user's own moves only, ${t.moves} moves).`,
    `Results: ${t.wins} wins, ${t.draws} draws, ${t.losses} losses.`,
    `Accuracy: ${t.accuracy}% (as White ${t.accuracyWhite ?? "n/a"}%, as Black ${t.accuracyBlack ?? "n/a"}%).`,
    `Per game: ${t.inaccuraciesPerGame} inaccuracies, ${t.mistakesPerGame} mistakes, ${t.blundersPerGame} blunders.`,
    "",
    "BY PHASE (user's moves):",
  ];
  for (const [k, p] of Object.entries(s.phases))
    if (p.moves) out.push(`  ${k}: ${p.moves} moves, ${p.inaccuracies} ?!, ${p.mistakes} ?, ${p.blunders} ??, avg win% lost per move ${p.perMove}, total ${p.winLost}`);
  out.push("", "MISTAKES + BLUNDERS BY KIND (heuristic, from the engine lines):");
  for (const m of s.mistakeTypes) {
    out.push(`  ${m.label}: ${m.count}`);
    for (const e of m.examples.slice(0, 4)) out.push(`    - ${exLine(e)}`);
  }
  out.push(
    "",
    `PUNISHING OPPONENT ERRORS: ${s.punish.chances} chances (opponent lost ≥10% win chance), user's next move kept the gain ${s.punish.taken} times, missed it ${s.punish.chances - s.punish.taken} times.`,
  );
  for (const e of s.punish.missed.slice(0, 6)) out.push(`    - ${exLine(e)}`);
  const c = s.conversion;
  out.push("", `CONVERSION: clearly winning (≥${WINNING}% win chance after move 10) in ${c.winning} games, won ${c.converted}.`);
  for (const e of c.spoiled) out.push(`    - spoiled (peak ${e.peak}%, ended ${e.result}), costliest move after the peak: ${exLine(e)}`);
  out.push(`DEFENCE: clearly lost (≤${LOSING}%) in ${c.losing} games, saved ${c.saved}.`);
  const tm = s.time;
  if (tm.movesWithClock)
    out.push(
      "",
      `CLOCK: ${tm.lowTimeMoves} of ${tm.movesWithClock} moves with little time left (<10% of base or <15s). Mistake+blunder rate: ${pct(tm.errorRateLow)} low on time vs ${pct(tm.errorRateNormal)} otherwise.`,
    );
  out.push("", "OPENINGS (family, user's colour: W/D/L, avg user win% after move 12):");
  for (const o of s.openings) out.push(`  ${o.name} as ${o.color}: ${o.wins}/${o.draws}/${o.losses}, ${o.winAt12 ?? "n/a"}%`);
  out.push("", "GAMES (newest first):");
  for (const g of s.games)
    out.push(`  ${g.id} ${g.date.slice(0, 10)} ${g.color} vs ${g.opponent}${g.opponentRating ? ` (${g.opponentRating})` : ""}: ${g.result}, ${g.accuracy}%, ${g.mistakes}?/${g.blunders}??${g.opening ? `, ${g.opening}` : ""}`);
  if (opts.details?.length) {
    out.push("", "DETAILS OF THE COSTLIEST MOMENTS:");
    for (const { analysis, example } of opts.details) {
      const m = analysis.moves[example.ply - 1];
      if (m) out.push(`[${example.gameId}]`, moveDetail(m), "");
    }
  }
  return out.join("\n");
}
