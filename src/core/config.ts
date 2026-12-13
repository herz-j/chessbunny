import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { cpus } from "node:os";

/** Project root, independent of the current working directory (the MCP server may be launched from anywhere). */
export const ROOT = join(import.meta.dir, "..", "..");
export const DATA_DIR = process.env.CHESSBUNNY_DATA ?? join(ROOT, "data");
export const ANALYSIS_DIR = join(DATA_DIR, "analysis");

export interface Config {
  lichessUser: string;
  chesscomUser: string;
  /** Personal Lichess API token, for the opening explorer (falls back to $LICHESS_TOKEN). Never sent to the browser. */
  lichessToken: string;
  /** Search depth per position for full-game reviews. */
  depth: number;
  /** Search depth for games analysed in bulk for a pattern report (lower = faster; a game opened later keeps it until re-analysed). */
  batchDepth: number;
  /** Time cap per position in a game review (ms): stops rare positions where depth explodes. */
  maxMsPerPosition: number;
  threads: number;
  hashMb: number;
  stockfishPath: string;
  /** Model alias passed to `claude -p` ("" = Claude Code default). */
  claudeModel: string;
}

const defaults: Config = {
  lichessUser: "",
  chesscomUser: "",
  lichessToken: "",
  depth: 16,
  batchDepth: 12,
  maxMsPerPosition: 2500,
  threads: Math.max(1, cpus().length - 1),
  hashMb: 256,
  // Prefer an official CPU-optimised build in engines/ over the (often generic) system package.
  stockfishPath:
    process.env.STOCKFISH_PATH ??
    (existsSync(join(ROOT, "engines", "stockfish")) ? join(ROOT, "engines", "stockfish") : null) ??
    Bun.which("stockfish") ??
    "stockfish",
  claudeModel: "",
};

const CONFIG_FILE = join(DATA_DIR, "config.json");

export async function ensureDataDirs() {
  await mkdir(ANALYSIS_DIR, { recursive: true });
}

/** Only the values the user set; defaults stay out of the file so they can still change (e.g. a new engines/ binary). */
async function loadSaved(): Promise<Partial<Config>> {
  const f = Bun.file(CONFIG_FILE);
  return (await f.exists()) ? await f.json() : {};
}

export async function loadConfig(): Promise<Config> {
  return { ...defaults, ...(await loadSaved()) };
}

export async function saveConfig(patch: Partial<Config>): Promise<Config> {
  await ensureDataDirs();
  const saved: Partial<Config> = { ...(await loadSaved()), ...patch };
  for (const k of Object.keys(saved) as (keyof Config)[]) {
    if (saved[k] === defaults[k]) delete saved[k];
  }
  await Bun.write(CONFIG_FILE, JSON.stringify(saved, null, 2));
  return { ...defaults, ...saved };
}

/** What the web UI gets: the config without secrets. */
export type PublicConfig = Omit<Config, "lichessToken"> & { lichessTokenSet: boolean };

export function publicConfig(cfg: Config): PublicConfig {
  const { lichessToken, ...rest } = cfg;
  return { ...rest, lichessTokenSet: !!(lichessToken || process.env.LICHESS_TOKEN) };
}
