// Free analysis boards: a position the user set up (or the normal start) plus a main line they played on it,
// saved in data/studies/<id>.json. Each board has its own coach chat ("study:<id>").

import { join } from "node:path";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { Chess, DEFAULT_POSITION, validateFen } from "chess.js";
import { DATA_DIR } from "./config.ts";

export interface Study {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  startFen: string;
  /** Main line in SAN, played from startFen. */
  moves: string[];
  /** What the user wants to look at: shown to the coach. */
  notes: string;
  orientation: "white" | "black";
  /** Set when the board was opened from a position in one of the user's games. */
  from?: { gameId: string; ply: number; label: string };
}

export type StudyListItem = Pick<Study, "id" | "title" | "createdAt" | "updatedAt" | "startFen" | "from"> & { moves: number };

const STUDIES_DIR = join(DATA_DIR, "studies");
const file = (id: string) => join(STUDIES_DIR, id.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json");

/** Checks a position more strictly than chess.js: Stockfish must be able to search it. */
export function checkPosition(fen: string): string | null {
  const v = validateFen(fen);
  if (!v.ok) return v.error ?? "Invalid FEN";
  const [board, turn, castling] = fen.split(" ");
  // The side that just moved can't be in check.
  try {
    const other = new Chess(fen.replace(/ [wb] [^ ]+ [^ ]+ /, ` ${turn === "w" ? "b" : "w"} - - `));
    if (other.inCheck()) return `The side not to move (${turn === "w" ? "Black" : "White"}) is in check.`;
  } catch (e) {
    return (e as Error).message;
  }
  // Castling rights need the king and rook on their home squares.
  const chess = new Chess(fen);
  const at = (sq: string) => chess.get(sq as any);
  const need: Record<string, [string, string, "w" | "b"]> = { K: ["e1", "h1", "w"], Q: ["e1", "a1", "w"], k: ["e8", "h8", "b"], q: ["e8", "a8", "b"] };
  for (const c of castling === "-" ? "" : castling!) {
    const [k, r, col] = need[c]!;
    if (at(k)?.type !== "k" || at(k)?.color !== col || at(r)?.type !== "r" || at(r)?.color !== col) return `Castling right "${c}" needs the king and rook on their home squares.`;
  }
  if ((board!.match(/[PNBRQ]/g) ?? []).length > 15 || (board!.match(/[pnbrq]/g) ?? []).length > 15) return "Too many pieces for one side.";
  return null;
}

/** Plays SAN moves from a FEN, keeping the legal prefix. */
export function playMoves(fen: string, moves: string[]): string[] {
  const chess = new Chess(fen);
  const out: string[] = [];
  for (const m of moves) {
    try {
      out.push(chess.move(m).san);
    } catch {
      break;
    }
  }
  return out;
}

export async function loadStudy(id: string): Promise<Study | null> {
  const f = Bun.file(file(id));
  return (await f.exists()) ? await f.json() : null;
}

async function writeStudy(s: Study) {
  await mkdir(STUDIES_DIR, { recursive: true });
  await Bun.write(file(s.id), JSON.stringify(s, null, 2));
}

export async function createStudy(input: { title?: string; startFen?: string; moves?: string[]; notes?: string; orientation?: string; from?: Study["from"] }): Promise<Study> {
  const startFen = input.startFen?.trim() || DEFAULT_POSITION;
  const err = checkPosition(startFen);
  if (err) throw new Error(err);
  const now = new Date().toISOString();
  const turn = startFen.split(" ")[1];
  const s: Study = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    title: input.title?.trim() || (startFen === DEFAULT_POSITION ? "New game" : "Custom position"),
    createdAt: now,
    updatedAt: now,
    startFen,
    moves: playMoves(startFen, input.moves ?? []),
    notes: input.notes?.trim() ?? "",
    orientation: input.orientation === "black" || input.orientation === "white" ? input.orientation : turn === "b" ? "black" : "white",
    from: input.from,
  };
  await writeStudy(s);
  return s;
}

export async function updateStudy(id: string, patch: { title?: string; moves?: string[]; notes?: string; orientation?: string }): Promise<Study | null> {
  const s = await loadStudy(id);
  if (!s) return null;
  if (typeof patch.title === "string" && patch.title.trim()) s.title = patch.title.trim().slice(0, 200);
  if (typeof patch.notes === "string") s.notes = patch.notes.trim().slice(0, 4000);
  if (Array.isArray(patch.moves)) s.moves = playMoves(s.startFen, patch.moves.map(String));
  if (patch.orientation === "white" || patch.orientation === "black") s.orientation = patch.orientation;
  s.updatedAt = new Date().toISOString();
  await writeStudy(s);
  return s;
}

export async function deleteStudy(id: string): Promise<boolean> {
  try {
    await unlink(file(id));
    return true;
  } catch {
    return false;
  }
}

export async function listStudies(): Promise<StudyListItem[]> {
  let names: string[] = [];
  try {
    names = (await readdir(STUDIES_DIR)).filter((n) => n.endsWith(".json"));
  } catch {}
  const all = await Promise.all(names.map((n) => Bun.file(join(STUDIES_DIR, n)).json().catch(() => null) as Promise<Study | null>));
  return all
    .filter((s): s is Study => !!s)
    .map(({ moves, notes, orientation, ...rest }) => ({ ...rest, moves: moves.length }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Context for the coach: the scenario, the main line, and what is on the board right now. */
export function studyText(s: Study, opts: { first: boolean; ply?: number; variation?: { fromPly: number; moves: string[]; fen: string } }): string {
  const out: string[] = [];
  const line = (fen: string, sans: string[]) => {
    const [, turn, , , , num] = fen.split(" ");
    let n = Number(num);
    let white = turn === "w";
    const parts: string[] = [];
    sans.forEach((m, i) => {
      if (white) parts.push(`${n}. ${m}`);
      else parts.push(i === 0 ? `${n}... ${m}` : m);
      if (!white) n++;
      white = !white;
    });
    return parts.join(" ");
  };
  if (opts.first) {
    out.push(
      `The user is on a free analysis board ("${s.title}"), not one of their played games: no Stockfish review exists, and there is no game result.`,
      s.startFen === DEFAULT_POSITION ? "It starts from the normal starting position." : `It starts from a position the user set up: ${s.startFen}`,
    );
    if (s.from) out.push(`They took this position from their game ${s.from.gameId}, after ${s.from.label}.`);
    if (s.notes) out.push("", "What the user wants to look at:", s.notes);
    out.push("", "Use analyze_position and analyze_line to check every claim before you make it.");
  }
  const chess = new Chess(s.startFen);
  const fens = [s.startFen];
  for (const m of s.moves) fens.push(chess.move(m).after);
  out.push("", s.moves.length ? `Main line so far: ${line(s.startFen, s.moves)}` : "No moves played on the board yet.");
  const ply = Math.max(0, Math.min(s.moves.length, opts.ply ?? s.moves.length));
  if (opts.variation?.moves.length) {
    const from = opts.variation.fromPly;
    out.push(`The user is trying a side line: after ${from ? line(s.startFen, s.moves.slice(0, from)) : "the start position"} they play ${opts.variation.moves.join(" ")}.`, `Current board FEN: ${opts.variation.fen}`);
  } else {
    out.push(ply === s.moves.length ? `The board shows the latest position (FEN ${fens[ply]}).` : `The board shows the position after ${line(s.startFen, s.moves.slice(0, ply))} (FEN ${fens[ply]}).`);
  }
  return out.join("\n");
}
