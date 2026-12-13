#!/usr/bin/env bun
// MCP server (stdio) exposing Stockfish-backed game analysis to Claude.
// Register with:  claude mcp add chessbunny -- bun /path/to/chessbunny/src/mcp.ts
// NOTE: stdout is the MCP channel. Never console.log here; use console.error.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Chess } from "chess.js";
import { loadConfig } from "./core/config.ts";
import { getGame, importPgn, listGames, refreshGames, userColor, type Source } from "./core/games.ts";
import { analysePosition, formatScore, getOrAnalyse, loadAnalysis } from "./core/analysis.ts";
import { computePatterns, patternsText, type PatternInput } from "./core/patterns.ts";
import { gameHeader, gameListLine, moveDetail, reviewText } from "./core/report.ts";
import { shutdownEngines } from "./core/engine.ts";
import { RATINGS, SPEEDS, explore, explorerText, masterGamePgn, positionAfter, type ExplorerQuery } from "./core/explorer.ts";

const server = new McpServer({ name: "chessbunny", version: "0.1.0" });

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });

server.registerTool(
  "list_games",
  {
    description:
      "List the user's chess games (newest first) from the local store, with result from the user's perspective and accuracy if already analysed. Set refresh=true to first download recent games from Lichess/Chess.com.",
    inputSchema: {
      source: z.enum(["lichess", "chesscom", "pgn"]).optional().describe("Only games from this source"),
      limit: z.number().int().min(1).max(200).default(20),
      refresh: z.boolean().default(false).describe("Fetch new games from the sites first"),
    },
  },
  async ({ source, limit, refresh }) => {
    let note = "";
    if (refresh) {
      const r = await refreshGames(50);
      note = `Fetched ${r.fetched} games (${r.added} new).${r.errors.length ? " Errors: " + r.errors.join("; ") : ""}\n\n`;
    }
    const cfg = await loadConfig();
    const games = (await listGames(source as Source | undefined)).slice(0, limit);
    if (!games.length) return text(note + "No games stored. Call with refresh=true, or import a PGN with analyze_pgn.");
    const lines = await Promise.all(games.map(async (g) => gameListLine(g, cfg, await loadAnalysis(g.id))));
    return text(note + lines.join("\n"));
  },
);

server.registerTool(
  "get_game_review",
  {
    description:
      "Full Stockfish review of a stored game: accuracy per side, key moments (mistakes/blunders with the engine's preferred move and refutation line) and all moves with evals. Runs the engine if the game hasn't been analysed yet (may take a minute). Base all chess claims on this data.",
    inputSchema: { game_id: z.string().describe('Game id as shown by list_games, e.g. "lichess:abcd1234"') },
  },
  async ({ game_id }) => {
    const g = await getGame(game_id);
    if (!g) return fail(`Unknown game id ${game_id}. Use list_games.`);
    const a = await getOrAnalyse(g);
    return text(reviewText(g, a, await loadConfig()));
  },
);

server.registerTool(
  "get_move",
  {
    description:
      "Details for one move of an analysed game (by ply: 1 = White's first move), plus a fresh deeper multi-line engine look at the position before the move, so alternatives can be compared.",
    inputSchema: {
      game_id: z.string(),
      ply: z.number().int().min(1),
      multipv: z.number().int().min(1).max(5).default(3),
    },
  },
  async ({ game_id, ply, multipv }) => {
    const g = await getGame(game_id);
    if (!g) return fail(`Unknown game id ${game_id}.`);
    const a = await getOrAnalyse(g);
    const m = a.moves[ply - 1];
    if (!m) return fail(`Ply ${ply} out of range (game has ${a.moves.length} plies).`);
    const lines = await analysePosition(m.fenBefore, { multipv, depth: 22 });
    const top = lines.map((l, i) => `  ${i + 1}. ${l.scoreText}  ${l.san.join(" ")}`).join("\n");
    return text(`${gameHeader(g, await loadConfig())}\n\n${moveDetail(m)}\n\nTop engine lines in the position before the move (depth 22):\n${top}`);
  },
);

server.registerTool(
  "analyze_position",
  {
    description: "Stockfish evaluation of any position: the top N lines with scores (White's point of view; positive = White better, #N = mate in N).",
    inputSchema: {
      fen: z.string(),
      multipv: z.number().int().min(1).max(5).default(3),
      depth: z.number().int().min(8).max(30).default(20),
    },
  },
  async ({ fen, multipv, depth }) => {
    let chess: Chess;
    try {
      chess = new Chess(fen);
    } catch (e) {
      return fail(`Invalid FEN: ${(e as Error).message}`);
    }
    if (chess.isGameOver()) return text(`Game over in this position (${chess.isCheckmate() ? "checkmate" : "draw"}).`);
    const lines = await analysePosition(fen, { multipv, depth });
    return text(`${chess.turn() === "w" ? "White" : "Black"} to move.\n` + lines.map((l, i) => `${i + 1}. ${l.scoreText} (d${l.depth})  ${l.san.join(" ")}`).join("\n"));
  },
);

server.registerTool(
  "analyze_line",
  {
    description:
      'Play a sequence of moves (SAN like "Nf3" or UCI like "g1f3") from a FEN and get the engine eval after each move. Use this to verify any "what if" variation before presenting it.',
    inputSchema: {
      fen: z.string(),
      moves: z.array(z.string()).min(1).max(20),
      depth: z.number().int().min(8).max(26).default(18),
    },
  },
  async ({ fen, moves, depth }) => {
    let chess: Chess;
    try {
      chess = new Chess(fen);
    } catch (e) {
      return fail(`Invalid FEN: ${(e as Error).message}`);
    }
    const out: string[] = [];
    for (const mv of moves) {
      let played;
      try {
        played = /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(mv)
          ? chess.move({ from: mv.slice(0, 2), to: mv.slice(2, 4), promotion: mv[4] })
          : chess.move(mv);
      } catch {
        out.push(`${mv}: ILLEGAL in position ${chess.fen()}. Stopped.`);
        break;
      }
      if (chess.isGameOver()) {
        out.push(`${played.san}: ${chess.isCheckmate() ? "checkmate" : "draw"}`);
        break;
      }
      const [best] = await analysePosition(chess.fen(), { multipv: 1, depth });
      out.push(`${played.san}: ${best ? `${best.scoreText}, best reply line ${best.san.slice(0, 6).join(" ")}` : "?"}`);
    }
    out.push(`Final FEN: ${chess.fen()}`);
    return text(out.join("\n"));
  },
);

server.registerTool(
  "analyze_pgn",
  {
    description: "Import a PGN (e.g. pasted by the user), store it, and return its full Stockfish review.",
    inputSchema: { pgn: z.string() },
  },
  async ({ pgn }) => {
    let g;
    try {
      g = await importPgn(pgn);
    } catch (e) {
      return fail(`Could not import PGN: ${(e as Error).message}`);
    }
    const a = await getOrAnalyse(g);
    return text(reviewText(g, a, await loadConfig()));
  },
);

server.registerTool(
  "get_player_stats",
  {
    description:
      "Patterns in the user's own play over their already-analysed recent games: accuracy, errors per phase, kinds of mistakes (dropped material, missed tactics, mates), how often they punish opponent errors, conversion of winning positions, play under time pressure, and results by opening, with example moves (game id + ply). Use this to find recurring weaknesses.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(30).describe("Consider at most this many recent games"),
      source: z.enum(["lichess", "chesscom", "pgn"]).optional(),
    },
  },
  async ({ limit, source }) => {
    const cfg = await loadConfig();
    const games = (await listGames(source as Source | undefined)).slice(0, limit);
    const rows: PatternInput[] = [];
    for (const g of games) {
      const color = userColor(g, cfg);
      const analysis = color && g.result !== "*" && (await loadAnalysis(g.id));
      if (color && analysis) rows.push({ game: g, analysis, color });
    }
    if (!rows.length) return text(`None of the ${games.length} most recent games has been analysed yet. Analyse some with get_game_review first.`);
    return text(`Analysed games considered: ${rows.length} (of ${games.length} recent)\n\n${patternsText(computePatterns(rows))}`);
  },
);

server.registerTool(
  "opening_explorer",
  {
    description:
      "Opening theory and practice from the Lichess Opening Explorer: which moves are played from a position, how often, how they score, the opening's ECO name, and notable games. " +
      'db "masters" = over-the-board games of 2200+ players (what theory plays); "lichess" = online games, filterable by rating and speed (what people at a given level play, which traps work); ' +
      '"player" = one Lichess user\'s own games with one colour. Give the position as a FEN, as moves from the start position, or both (moves played from the FEN). ' +
      "Use this before explaining an opening or judging an opening move, instead of working out theory from scratch.",
    inputSchema: {
      fen: z.string().optional().describe("Starting position (default: the initial position)"),
      moves: z.array(z.string()).max(60).optional().describe('Moves (SAN like "e4" or UCI like "e2e4") played from the FEN'),
      db: z.enum(["masters", "lichess", "player"]).default("masters"),
      ratings: z.array(z.number().int()).optional().describe(`lichess db: rating buckets (lower bounds) from ${RATINGS.join(", ")}; e.g. [1600, 1800] for 1600-1999`),
      speeds: z.array(z.enum(SPEEDS)).optional().describe("lichess / player db: time controls (default all)"),
      player: z.string().optional().describe("player db: Lichess username (default: the user's own)"),
      color: z.enum(["white", "black"]).optional().describe("player db: the player's colour (default white)"),
      since: z.number().int().min(1952).optional().describe("masters db: only games from this year on"),
      max_moves: z.number().int().min(1).max(30).default(12),
      top_games: z.number().int().min(0).max(15).default(4),
    },
  },
  async ({ fen, moves, db, ratings, speeds, player, color, since, max_moves, top_games }) => {
    let pos: string;
    try {
      pos = positionAfter(fen, moves);
    } catch (e) {
      return fail((e as Error).message);
    }
    if (db === "player") player ||= (await loadConfig()).lichessUser;
    if (db === "player" && !player) return fail("No player given and no Lichess username set in Settings.");
    if (ratings?.some((r) => !(RATINGS as readonly number[]).includes(r))) return fail(`ratings must be from ${RATINGS.join(", ")}`);
    const q: ExplorerQuery = { db, fen: pos, ratings, speeds, player, color, since, moves: max_moves, topGames: top_games };
    try {
      return text(`FEN: ${pos}\n${explorerText(q, await explore(q))}`);
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

server.registerTool(
  "get_master_game",
  {
    description: "Full PGN of a game from the opening explorer's masters database, by the id it shows. Use it to show a model game for an opening or structure.",
    inputSchema: { id: z.string().describe("8-character game id from opening_explorer (masters db)") },
  },
  async ({ id }) => {
    try {
      return text(await masterGamePgn(id));
    } catch (e) {
      return fail((e as Error).message);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("chessbunny MCP server running");

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    shutdownEngines();
    process.exit(0);
  });
process.stdin.on("close", () => {
  shutdownEngines();
  process.exit(0);
});
