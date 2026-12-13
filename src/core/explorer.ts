// Lichess Opening Explorer (https://lichess.org/api#tag/Opening-Explorer): which moves are played
// from a position, how they score, and notable games. Needs a personal Lichess API token
// (lichess.org/account/oauth/token, no scopes needed) for the lichess and player databases;
// the masters database also works without one. Answers are cached in data/explorer/.

import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { Chess } from "chess.js";
import { DATA_DIR, loadConfig } from "./config.ts";

const BASE = "https://explorer.lichess.ovh";
const UA = "chessbunny/0.1 (personal game analysis tool)";
const CACHE_DIR = join(DATA_DIR, "explorer");

export type ExplorerDb = "masters" | "lichess" | "player";
export const SPEEDS = ["ultraBullet", "bullet", "blitz", "rapid", "classical", "correspondence"] as const;
export const RATINGS = [0, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2500] as const;

export interface ExplorerQuery {
  db: ExplorerDb;
  fen: string;
  /** lichess / player: time controls to include. */
  speeds?: string[];
  /** lichess: rating buckets (lower bounds, see RATINGS). */
  ratings?: number[];
  /** player: whose games, and with which colour. */
  player?: string;
  color?: "white" | "black";
  /** masters: only games from this year on. */
  since?: number;
  moves?: number;
  topGames?: number;
}

interface ExplorerGame {
  id: string;
  uci?: string;
  winner?: "white" | "black" | null;
  white: { name: string; rating?: number };
  black: { name: string; rating?: number };
  year?: number;
  month?: string;
  speed?: string;
}

interface ExplorerMove {
  uci: string;
  san: string;
  averageRating?: number;
  performance?: number;
  white: number;
  draws: number;
  black: number;
  game?: ExplorerGame | null;
  opening?: { eco: string; name: string } | null;
}

export interface ExplorerResult {
  white: number;
  draws: number;
  black: number;
  moves: ExplorerMove[];
  topGames?: ExplorerGame[];
  recentGames?: ExplorerGame[];
  opening?: { eco: string; name: string } | null;
}

export async function lichessToken(): Promise<string> {
  return (await loadConfig()).lichessToken || process.env.LICHESS_TOKEN || "";
}

/** Plays SAN or UCI moves from a FEN (default: start position) and returns the resulting FEN. Throws on an illegal move. */
export function positionAfter(fen: string | undefined, moves: string[] = []): string {
  const chess = fen ? new Chess(fen) : new Chess();
  for (const mv of moves) {
    try {
      if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(mv)) chess.move({ from: mv.slice(0, 2), to: mv.slice(2, 4), promotion: mv[4] });
      else chess.move(mv);
    } catch {
      throw new Error(`Illegal move ${mv} in position ${chess.fen()}`);
    }
  }
  return chess.fen();
}

function buildUrl(q: ExplorerQuery): string {
  const p = new URLSearchParams({ fen: q.fen, moves: String(q.moves ?? 12), topGames: String(q.topGames ?? 4) });
  if (q.db === "masters") {
    if (q.since) p.set("since", String(q.since));
  } else {
    p.set("variant", "standard");
    if (q.speeds?.length) p.set("speeds", q.speeds.join(","));
    p.set("recentGames", "0");
  }
  if (q.db === "lichess" && q.ratings?.length) p.set("ratings", q.ratings.join(","));
  if (q.db === "player") {
    if (!q.player) throw new Error("The player database needs a player name.");
    p.set("player", q.player);
    p.set("color", q.color ?? "white");
    p.set("recentGames", "4");
  }
  return `${BASE}/${q.db}?${p}`;
}

/** Masters data never changes; the Lichess database is updated monthly; a player's games change daily. */
const MAX_AGE_MS: Record<ExplorerDb, number> = { masters: Infinity, lichess: 30 * 86400e3, player: 86400e3 };

async function cached<T>(key: string, maxAgeMs: number, load: () => Promise<T>): Promise<T> {
  const file = join(CACHE_DIR, `${new Bun.CryptoHasher("sha1").update(key).digest("hex")}.json`);
  const f = Bun.file(file);
  if ((await f.exists()) && Date.now() - f.lastModified < maxAgeMs) return f.json();
  const data = await load();
  await mkdir(CACHE_DIR, { recursive: true });
  await Bun.write(file, JSON.stringify(data));
  return data;
}

async function request(url: string): Promise<Response> {
  const token = await lichessToken();
  const headers: Record<string, string> = { "User-Agent": UA };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (res.status === 401)
    throw new Error(
      token
        ? "Lichess rejected the API token (401). Check the token in chessbunny's Settings."
        : "This explorer database needs a Lichess API token (only the masters database works without one). Create a personal token (no scopes needed) at https://lichess.org/account/oauth/token and enter it in chessbunny's Settings (or set LICHESS_TOKEN).",
    );
  if (res.status === 429) throw new Error("Lichess rate limit hit (429). Wait a minute before asking the explorer again.");
  if (!res.ok) throw new Error(`Lichess explorer error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

export async function explore(q: ExplorerQuery): Promise<ExplorerResult> {
  const url = buildUrl(q);
  return cached(url, MAX_AGE_MS[q.db], async () => {
    const res = await request(url);
    if (q.db !== "player") return res.json();
    // The player database streams NDJSON while it indexes the player's games; the last line is the most complete.
    const lines = (await res.text()).trim().split("\n").filter(Boolean);
    return JSON.parse(lines[lines.length - 1] ?? "{}");
  });
}

/** PGN of a game from the masters database (ids come from topGames / per-move games). */
export async function masterGamePgn(id: string): Promise<string> {
  if (!/^[A-Za-z0-9]{8}$/.test(id)) throw new Error(`Invalid game id ${id}`);
  return cached(`masters-pgn:${id}`, Infinity, async () => (await request(`${BASE}/masters/pgn/${id}`)).text());
}

// ---------------- text for Claude ----------------

const pct = (n: number, total: number) => (total ? `${Math.round((100 * n) / total)}%` : "-");
const fmtInt = (n: number) => n.toLocaleString("en-US");

function gameLine(g: ExplorerGame, db: ExplorerDb): string {
  const res = g.winner === "white" ? "1-0" : g.winner === "black" ? "0-1" : "½-½";
  const who = (p: { name: string; rating?: number }) => `${p.name}${p.rating ? ` (${p.rating})` : ""}`;
  const when = g.month ?? g.year ?? "";
  return `${who(g.white)} – ${who(g.black)} ${res}${when ? `, ${when}` : ""}${g.speed ? `, ${g.speed}` : ""}  [id ${g.id}${db === "masters" ? "" : `, lichess.org/${g.id}`}]`;
}

export function explorerText(q: ExplorerQuery, r: ExplorerResult): string {
  const chess = new Chess(q.fen);
  const moveNo = Number(q.fen.split(" ")[5] ?? 1);
  const prefix = chess.turn() === "w" ? `${moveNo}.` : `${moveNo}...`;
  const total = r.white + r.draws + r.black;
  const label =
    q.db === "masters"
      ? `Masters database (over-the-board games, players 2200+${q.since ? `, since ${q.since}` : ""})`
      : q.db === "lichess"
        ? `Lichess database (${q.ratings?.length ? `ratings ${q.ratings.join("/")}+` : "all ratings"}, ${q.speeds?.length ? q.speeds.join("/") : "all speeds"})`
        : `Games of ${q.player} as ${q.color ?? "white"} on Lichess${q.speeds?.length ? ` (${q.speeds.join("/")})` : ""}`;

  const out: string[] = [];
  if (r.opening) out.push(`Opening: ${r.opening.eco} ${r.opening.name}`);
  out.push(`${label}: ${fmtInt(total)} games. ${chess.turn() === "w" ? "White" : "Black"} to move.`);
  if (!total) {
    out.push("No games reach this position: it is out of this database (out of book).");
    return out.join("\n");
  }
  out.push(`Overall: White ${pct(r.white, total)} · draw ${pct(r.draws, total)} · Black ${pct(r.black, total)}`, "", "Moves (share of games; White/draw/Black results; average rating):");
  for (const m of r.moves) {
    const n = m.white + m.draws + m.black;
    const extra = [
      m.averageRating ? `avg ${m.averageRating}` : "",
      m.performance ? `perf ${m.performance}` : "",
      m.opening ? `→ ${m.opening.eco} ${m.opening.name}` : "",
      n === 1 && m.game ? `only game: ${gameLine(m.game, q.db)}` : "",
    ].filter(Boolean);
    out.push(`  ${prefix}${m.san}  ${fmtInt(n)} (${pct(n, total)})  ${pct(m.white, n)}/${pct(m.draws, n)}/${pct(m.black, n)}${extra.length ? "  " + extra.join("; ") : ""}`);
  }
  const games = [...(r.topGames ?? []), ...(r.recentGames ?? [])];
  if (games.length) {
    out.push("", q.db === "player" ? "Recent games:" : "Notable games:");
    for (const g of games) {
      const san = g.uci ? r.moves.find((m) => m.uci === g.uci)?.san : undefined;
      out.push(`  ${san ? `${prefix}${san}: ` : ""}${gameLine(g, q.db)}`);
    }
  }
  return out.join("\n");
}
