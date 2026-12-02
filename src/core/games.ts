// Fetching games from Lichess / Chess.com and keeping a local store in data/games.json.

import { join } from "node:path";
import { DATA_DIR, ensureDataDirs, loadConfig } from "./config.ts";

export type Source = "lichess" | "chesscom" | "pgn";

export interface Player {
  name: string;
  rating?: number;
}

export interface Game {
  id: string; // "<source>:<site id>"
  source: Source;
  url?: string;
  white: Player;
  black: Player;
  result: string; // "1-0" | "0-1" | "1/2-1/2" | "*"
  date: string; // ISO
  timeControl?: string; // e.g. "180+2"
  speed?: string; // bullet / blitz / rapid / classical / daily
  opening?: string;
  termination?: string;
  pgn: string;
}

const UA = "chessbunny/0.1 (personal game analysis tool)";
const GAMES_FILE = join(DATA_DIR, "games.json");

// ---------- store ----------

let cache: Record<string, Game> | null = null;

async function readStore(): Promise<Record<string, Game>> {
  if (cache) return cache;
  const f = Bun.file(GAMES_FILE);
  cache = (await f.exists()) ? await f.json() : {};
  return cache!;
}

async function writeStore(store: Record<string, Game>) {
  await ensureDataDirs();
  cache = store;
  await Bun.write(GAMES_FILE, JSON.stringify(store));
}

/** Re-read from disk (another process, e.g. the MCP server, may have added games). */
export function invalidateGames() {
  cache = null;
}

export async function listGames(source?: Source): Promise<Game[]> {
  invalidateGames();
  const all = Object.values(await readStore());
  return all.filter((g) => !source || g.source === source).sort((a, b) => b.date.localeCompare(a.date));
}

export async function getGame(id: string): Promise<Game | undefined> {
  const store = await readStore();
  if (store[id]) return store[id];
  invalidateGames();
  return (await readStore())[id];
}

export async function saveGames(games: Game[]): Promise<number> {
  invalidateGames();
  const store = await readStore();
  let added = 0;
  for (const g of games) {
    if (!store[g.id]) added++;
    store[g.id] = g;
  }
  await writeStore(store);
  return added;
}

/** Which colour the configured user played in this game, if any. */
export function userColor(g: Game, cfg: { lichessUser: string; chesscomUser: string }): "white" | "black" | null {
  const me = (g.source === "chesscom" ? cfg.chesscomUser : g.source === "lichess" ? cfg.lichessUser : "").toLowerCase();
  const names = [cfg.lichessUser, cfg.chesscomUser].map((n) => n.toLowerCase()).filter(Boolean);
  const candidates = me ? [me] : names;
  if (candidates.includes(g.white.name.toLowerCase())) return "white";
  if (candidates.includes(g.black.name.toLowerCase())) return "black";
  return null;
}

// ---------- PGN helpers ----------

export function pgnHeaders(pgn: string): Record<string, string> {
  const h: Record<string, string> = {};
  for (const m of pgn.matchAll(/^\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]/gm)) h[m[1]!] = m[2]!;
  return h;
}

function speedFromTc(tc?: string): string | undefined {
  if (!tc || tc === "-") return undefined;
  if (tc.includes("/")) return "daily";
  const [base, inc] = tc.split("+").map(Number);
  const est = (base ?? 0) + 40 * (inc ?? 0);
  if (est < 180) return "bullet";
  if (est < 480) return "blitz";
  if (est < 1500) return "rapid";
  return "classical";
}

/** Game time as HH:MM:SS UTC (Lichess: UTCTime, Chess.com: EndTime "22:53:57 GMT+0000"). */
function pgnTime(h: Record<string, string>): string {
  const t = h.UTCTime ?? h.EndTime ?? h.StartTime ?? "";
  return /^\d{2}:\d{2}:\d{2}/.test(t) ? t.slice(0, 8) : "00:00:00";
}

/** Import a pasted PGN as a game (id is derived from the PGN text, so re-importing is idempotent). */
export async function importPgn(pgn: string): Promise<Game> {
  const h = pgnHeaders(pgn);
  const hash = Bun.hash(pgn.trim()).toString(36);
  const date = (h.UTCDate ?? h.Date ?? "").replaceAll(".", "-");
  const url = (h.Link ?? h.Site)?.startsWith("http") ? (h.Link ?? h.Site)!.replace(/\?.*$/, "") : undefined;
  // Downloaded from a site? Use the site's id, so it matches games fetched via the API.
  const chesscom = url?.match(/chess\.com\/game\/(?:live|daily)\/(\d+)/)?.[1];
  const lichess = url?.match(/lichess\.org\/(\w{8})/)?.[1];
  const g: Game = {
    id: chesscom ? `chesscom:${chesscom}` : lichess ? `lichess:${lichess}` : `pgn:${hash}`,
    source: chesscom ? "chesscom" : lichess ? "lichess" : "pgn",
    url,
    white: { name: h.White ?? "White", rating: Number(h.WhiteElo) || undefined },
    black: { name: h.Black ?? "Black", rating: Number(h.BlackElo) || undefined },
    result: h.Result ?? "*",
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T${pgnTime(h)}Z` : new Date().toISOString(),
    timeControl: h.TimeControl,
    speed: speedFromTc(h.TimeControl),
    opening: h.Opening ?? (h.ECOUrl ? decodeURIComponent(h.ECOUrl.split("/").pop()!).replaceAll("-", " ") : h.ECO),
    termination: h.Termination,
    pgn: pgn.trim(),
  };
  const existing = await getGame(g.id);
  if (existing) return existing; // the API version has richer metadata
  await saveGames([g]);
  return g;
}

// ---------- Lichess ----------

export async function fetchLichess(user: string, max = 50): Promise<Game[]> {
  const url = `https://lichess.org/api/games/user/${encodeURIComponent(user)}?max=${max}&pgnInJson=true&opening=true&clocks=true`;
  const res = await fetch(url, { headers: { Accept: "application/x-ndjson", "User-Agent": UA } });
  if (!res.ok) throw new Error(`Lichess: HTTP ${res.status} for user "${user}"`);
  const text = await res.text();
  const games: Game[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const j = JSON.parse(line);
    if (j.variant !== "standard" && j.variant !== "fromPosition") continue;
    if (j.status === "aborted" || j.status === "noStart" || !j.pgn) continue;
    const result = j.winner === "white" ? "1-0" : j.winner === "black" ? "0-1" : j.status === "started" ? "*" : "1/2-1/2";
    games.push({
      id: `lichess:${j.id}`,
      source: "lichess",
      url: `https://lichess.org/${j.id}`,
      white: { name: j.players.white.user?.name ?? (j.players.white.aiLevel ? `Stockfish lvl ${j.players.white.aiLevel}` : "Anonymous"), rating: j.players.white.rating },
      black: { name: j.players.black.user?.name ?? (j.players.black.aiLevel ? `Stockfish lvl ${j.players.black.aiLevel}` : "Anonymous"), rating: j.players.black.rating },
      result,
      date: new Date(j.createdAt).toISOString(),
      timeControl: j.clock ? `${j.clock.initial}+${j.clock.increment}` : j.daysPerTurn ? `1/${j.daysPerTurn * 86400}` : undefined,
      speed: j.speed,
      opening: j.opening?.name,
      termination: j.status,
      pgn: j.pgn,
    });
  }
  return games;
}

// ---------- Chess.com ----------

export async function fetchChesscom(user: string, max = 50): Promise<Game[]> {
  const base = `https://api.chess.com/pub/player/${encodeURIComponent(user.toLowerCase())}/games/archives`;
  const res = await fetch(base, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Chess.com: HTTP ${res.status} for user "${user}"`);
  const archives: string[] = (await res.json()).archives ?? [];
  const games: Game[] = [];
  // Archives are monthly and oldest-first; walk backwards until we have enough.
  for (const archive of archives.reverse()) {
    if (games.length >= max) break;
    const r = await fetch(archive, { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error(`Chess.com: HTTP ${r.status} for ${archive}`);
    const month: any[] = (await r.json()).games ?? [];
    for (const j of month.reverse()) {
      if (games.length >= max) break;
      if (j.rules !== "chess" || !j.pgn) continue;
      const h = pgnHeaders(j.pgn);
      const siteId = String(j.url ?? "").split("/").pop() || j.uuid;
      const ecoUrl: string | undefined = j.eco ?? h.ECOUrl;
      const opening = ecoUrl ? decodeURIComponent(ecoUrl.split("/").pop()!).replaceAll("-", " ") : undefined;
      games.push({
        id: `chesscom:${siteId}`,
        source: "chesscom",
        url: j.url,
        white: { name: j.white.username, rating: j.white.rating },
        black: { name: j.black.username, rating: j.black.rating },
        result: h.Result ?? "*",
        date: new Date((j.end_time ?? 0) * 1000).toISOString(),
        timeControl: j.time_control,
        speed: j.time_class,
        opening,
        termination: h.Termination,
        pgn: j.pgn,
      });
    }
  }
  return games;
}

/** Pull recent games for the configured usernames and merge them into the store. */
export async function refreshGames(max = 50): Promise<{ added: number; fetched: number; errors: string[] }> {
  const cfg = await loadConfig();
  const errors: string[] = [];
  const all: Game[] = [];
  const jobs: Promise<void>[] = [];
  if (cfg.lichessUser)
    jobs.push(fetchLichess(cfg.lichessUser, max).then((g) => void all.push(...g), (e) => void errors.push(String(e.message ?? e))));
  if (cfg.chesscomUser)
    jobs.push(fetchChesscom(cfg.chesscomUser, max).then((g) => void all.push(...g), (e) => void errors.push(String(e.message ?? e))));
  if (jobs.length === 0) errors.push("No usernames configured. Set your Lichess and/or Chess.com username first.");
  await Promise.all(jobs);
  const added = all.length ? await saveGames(all) : 0;
  return { added, fetched: all.length, errors };
}
