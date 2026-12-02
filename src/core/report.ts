// Compact, LLM-friendly text renderings of games and analyses.
// Everything Claude says about a position should be grounded in these engine facts.

import { formatScore, type GameAnalysis, type MoveAnalysis } from "./analysis.ts";
import { userColor, type Game } from "./games.ts";
import type { Config } from "./config.ts";

const GLYPH: Record<string, string> = { inaccuracy: "?!", mistake: "?", blunder: "??" };

export function moveLabel(m: Pick<MoveAnalysis, "moveNumber" | "color" | "san">) {
  return `${m.moveNumber}${m.color === "w" ? "." : "..."} ${m.san}`;
}

export function gameHeader(g: Game, cfg: Config): string {
  const me = userColor(g, cfg);
  const lines = [
    `Game ${g.id}${g.url ? ` (${g.url})` : ""}`,
    `White: ${g.white.name}${g.white.rating ? ` (${g.white.rating})` : ""}  vs  Black: ${g.black.name}${g.black.rating ? ` (${g.black.rating})` : ""}`,
    `Result: ${g.result}${g.termination ? ` (${g.termination})` : ""}  |  ${g.speed ?? ""} ${g.timeControl ?? ""}  |  ${g.date.slice(0, 10)}`,
  ];
  if (g.opening) lines.push(`Opening: ${g.opening}`);
  if (me) lines.push(`The user played ${me.toUpperCase()}.`);
  return lines.join("\n");
}

export function gameListLine(g: Game, cfg: Config, analysed?: GameAnalysis | null): string {
  const me = userColor(g, cfg);
  let outcome = g.result;
  if (me && g.result !== "*") {
    const won = (me === "white" && g.result === "1-0") || (me === "black" && g.result === "0-1");
    outcome = g.result === "1/2-1/2" ? "draw" : won ? "win" : "loss";
  }
  const acc = analysed && me ? ` | my accuracy ${analysed.summary[me].accuracy}%` : analysed ? " | analysed" : "";
  return `${g.id} | ${g.date.slice(0, 10)} | ${g.white.name} (${g.white.rating ?? "?"}) vs ${g.black.name} (${g.black.rating ?? "?"}) | ${outcome} | ${g.speed ?? g.timeControl ?? ""}${g.opening ? ` | ${g.opening}` : ""}${acc}`;
}

export function moveDetail(m: MoveAnalysis): string {
  const parts = [
    `${moveLabel(m)}${GLYPH[m.classification] ?? ""}  [${m.classification}, ${m.phase}${m.clock ? `, clock ${m.clock}` : ""}]`,
    `  FEN before: ${m.fenBefore}`,
    `  Eval before: ${formatScore(m.evalBefore)}  ->  after: ${formatScore(m.evalAfter)}  (White win% ${m.winBefore} -> ${m.winAfter}; mover lost ${m.winLoss} win%)`,
  ];
  if (m.best && m.best.uci !== m.uci) parts.push(`  Engine preferred: ${m.best.san}  line: ${m.best.line.join(" ")}`);
  if (m.lineAfter.length) parts.push(`  Best continuation after the played move: ${m.lineAfter.join(" ")}`);
  if (m.tags.length) parts.push(`  Tags: ${m.tags.join(", ")}`);
  return parts.join("\n");
}

/** Full review: summary, key moments in detail, and a compact move table. */
export function reviewText(g: Game, a: GameAnalysis, cfg: Config): string {
  const s = a.summary;
  const out = [
    gameHeader(g, cfg),
    `Engine: ${a.engine}, depth ${a.depth}`,
    "",
    `Accuracy  White ${s.white.accuracy}% (ACPL ${s.white.acpl}; ${s.white.inaccuracies} inaccuracies, ${s.white.mistakes} mistakes, ${s.white.blunders} blunders)`,
    `          Black ${s.black.accuracy}% (ACPL ${s.black.acpl}; ${s.black.inaccuracies} inaccuracies, ${s.black.mistakes} mistakes, ${s.black.blunders} blunders)`,
    "",
    "KEY MOMENTS (most costly first):",
  ];
  for (const ply of a.keyMoments) out.push(moveDetail(a.moves[ply - 1]!), "");
  if (!a.keyMoments.length) out.push("  none: no move lost 5% or more win chance.", "");
  out.push("ALL MOVES (ply. move glyph eval-after):");
  const row: string[] = [];
  for (const m of a.moves) {
    row.push(`${m.color === "w" ? `${m.moveNumber}.` : ""}${m.san}${GLYPH[m.classification] ?? ""} (${formatScore(m.evalAfter)})`);
  }
  out.push(row.join(" "));
  return out.join("\n");
}
