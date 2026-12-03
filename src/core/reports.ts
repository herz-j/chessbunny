// Multi-game pattern reports: pick recent games, make sure they are analysed, aggregate, and save
// a snapshot in data/reports/<id>.json so later reports can be compared with earlier ones.
// Each report has its own coach chat (chat key "report:<id>").

import { join } from "node:path";
import { mkdir, readdir } from "node:fs/promises";
import { DATA_DIR, loadConfig } from "./config.ts";
import { listGames, userColor, type Game, type Source } from "./games.ts";
import { getOrAnalyse, loadAnalysis, type GameAnalysis } from "./analysis.ts";
import { computePatterns, patternsText, type PatternInput, type PatternStats } from "./patterns.ts";

export interface ReportFilter {
  count: number;
  source?: Source;
  speed?: string;
  color?: "white" | "black";
}

export interface Report {
  id: string;
  createdAt: string;
  filter: ReportFilter;
  /** Engine settings the analyses were made with (for fair comparisons later). */
  engine: string;
  /** Lowest search depth among the games (older analyses may be deeper than the batch depth). */
  depth: number;
  maxDepth?: number;
  stats: PatternStats;
}

export type ReportListItem = Pick<Report, "id" | "createdAt" | "filter"> & { totals: PatternStats["totals"] };

const REPORTS_DIR = join(DATA_DIR, "reports");
const file = (id: string) => join(REPORTS_DIR, id.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json");

export function depthText(r: Pick<Report, "depth" | "maxDepth">): string {
  return r.maxDepth && r.maxDepth !== r.depth ? `${r.depth}–${r.maxDepth}` : String(r.depth);
}

export function describeFilter(f: ReportFilter): string {
  return [`last ${f.count}`, f.speed, f.source === "chesscom" ? "Chess.com" : f.source === "lichess" ? "Lichess" : f.source === "pgn" ? "PGN" : null, f.color ? `as ${f.color}` : null]
    .filter(Boolean)
    .join(" · ");
}

/** The user's finished games matching the filter, newest first. */
export async function selectGames(f: ReportFilter): Promise<{ game: Game; color: "white" | "black" }[]> {
  const cfg = await loadConfig();
  const out: { game: Game; color: "white" | "black" }[] = [];
  for (const game of await listGames(f.source)) {
    const color = userColor(game, cfg);
    if (!color || game.result === "*") continue;
    if (f.speed && game.speed !== f.speed) continue;
    if (f.color && color !== f.color) continue;
    out.push({ game, color });
    if (out.length >= f.count) break;
  }
  return out;
}

export type BatchProgress = { game: number; games: number; gameId: string; done: number; total: number; cached: boolean };

export async function createReport(f: ReportFilter, onProgress?: (p: BatchProgress) => void): Promise<Report> {
  const picked = await selectGames(f);
  if (!picked.length) throw new Error("No finished games of yours match these filters.");
  const { batchDepth } = await loadConfig();
  const rows: PatternInput[] = [];
  let analysis: GameAnalysis | null = null;
  for (const [i, { game, color }] of picked.entries()) {
    const cached = !!(await loadAnalysis(game.id));
    onProgress?.({ game: i + 1, games: picked.length, gameId: game.id, done: 0, total: 0, cached });
    analysis = await getOrAnalyse(game, (done, total) => onProgress?.({ game: i + 1, games: picked.length, gameId: game.id, done, total, cached }), {
      depth: batchDepth,
    });
    rows.push({ game, analysis, color });
  }
  const now = new Date();
  const report: Report = {
    id: now.toISOString().replace(/[:.]/g, "-"),
    createdAt: now.toISOString(),
    filter: f,
    engine: analysis!.engine,
    depth: Math.min(...rows.map((r) => r.analysis.depth)),
    maxDepth: Math.max(...rows.map((r) => r.analysis.depth)),
    stats: computePatterns(rows),
  };
  await mkdir(REPORTS_DIR, { recursive: true });
  await Bun.write(file(report.id), JSON.stringify(report));
  return report;
}

export async function loadReport(id: string): Promise<Report | null> {
  const f = Bun.file(file(id));
  return (await f.exists()) ? await f.json() : null;
}

export async function listReports(): Promise<ReportListItem[]> {
  await mkdir(REPORTS_DIR, { recursive: true });
  const names = (await readdir(REPORTS_DIR)).filter((n) => n.endsWith(".json"));
  const out = await Promise.all(
    names.map(async (n) => {
      const r = (await Bun.file(join(REPORTS_DIR, n)).json()) as Report;
      return { id: r.id, createdAt: r.createdAt, filter: r.filter, totals: r.stats.totals };
    }),
  );
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Report as text for Claude, with full engine detail for the costliest few moments. */
export async function reportText(r: Report): Promise<string> {
  const s = r.stats;
  const examples = [...s.mistakeTypes.flatMap((t) => t.examples), ...s.punish.missed].sort((a, b) => b.winLoss - a.winLoss);
  const seen = new Set<string>();
  const details: { analysis: GameAnalysis; example: (typeof examples)[number] }[] = [];
  for (const e of examples) {
    const k = `${e.gameId}@${e.ply}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const analysis = await loadAnalysis(e.gameId);
    if (analysis) details.push({ analysis, example: e });
    if (details.length >= 8) break;
  }
  return [
    `Report ${r.id} (${describeFilter(r.filter)}), created ${r.createdAt.slice(0, 10)}, ${r.engine} depth ${depthText(r)}.`,
    patternsText(s, { details }),
  ].join("\n");
}
