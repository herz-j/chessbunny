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
import { analysePosition, formatScore, getOrAnalyse, loadAnalysis, type GameAnalysis } from "./core/analysis.ts";
import { gameHeader, gameListLine, moveDetail, reviewText } from "./core/report.ts";
import { shutdownEngines } from "./core/engine.ts";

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
      "Aggregate the user's performance over their already-analysed games: accuracy, blunders/mistakes per phase (opening/middlegame/endgame), results by colour and opening, and the costliest moments. Use this to find recurring weaknesses.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(30).describe("Consider at most this many recent games"),
      source: z.enum(["lichess", "chesscom", "pgn"]).optional(),
    },
  },
  async ({ limit, source }) => {
    const cfg = await loadConfig();
    const games = (await listGames(source as Source | undefined)).slice(0, limit);
    const rows: { g: (typeof games)[number]; a: GameAnalysis; me: "white" | "black" }[] = [];
    for (const g of games) {
      const me = userColor(g, cfg);
      const a = me && (await loadAnalysis(g.id));
      if (me && a) rows.push({ g, a, me });
    }
    if (!rows.length) return text(`None of the ${games.length} most recent games has been analysed yet. Analyse some with get_game_review first.`);

    const phase: Record<string, { moves: number; inacc: number; mist: number; blund: number; lost: number }> = {};
    const openings: Record<string, { n: number; w: number; d: number; l: number }> = {};
    const byColor = { white: { n: 0, acc: 0 }, black: { n: 0, acc: 0 } };
    const worst: string[] = [];
    let missedMates = 0;
    for (const { g, a, me } of rows) {
      const c = me === "white" ? "w" : "b";
      byColor[me].n++;
      byColor[me].acc += a.summary[me].accuracy;
      const won = (me === "white" && g.result === "1-0") || (me === "black" && g.result === "0-1");
      const o = (openings[g.opening ?? "Unknown"] ??= { n: 0, w: 0, d: 0, l: 0 });
      o.n++;
      if (g.result === "1/2-1/2") o.d++;
      else if (won) o.w++;
      else o.l++;
      for (const m of a.moves.filter((m) => m.color === c)) {
        const p = (phase[m.phase] ??= { moves: 0, inacc: 0, mist: 0, blund: 0, lost: 0 });
        p.moves++;
        p.lost += m.winLoss;
        if (m.classification === "inaccuracy") p.inacc++;
        if (m.classification === "mistake") p.mist++;
        if (m.classification === "blunder") {
          p.blund++;
          worst.push(`${g.id} ply ${m.ply}: ${m.moveNumber}${m.color === "w" ? "." : "..."}${m.san}?? (-${m.winLoss}% , best ${m.best?.san ?? "?"}) [${m.phase}${m.clock ? `, clock ${m.clock}` : ""}]`);
        }
        if (m.tags.includes("missed-mate")) missedMates++;
      }
    }
    const out = [`Analysed games considered: ${rows.length} (of ${games.length} recent)`];
    for (const c of ["white", "black"] as const)
      if (byColor[c].n) out.push(`As ${c}: ${byColor[c].n} games, avg accuracy ${(byColor[c].acc / byColor[c].n).toFixed(1)}%`);
    out.push("", "By phase (user's moves):");
    for (const [k, p] of Object.entries(phase))
      out.push(`  ${k}: ${p.moves} moves, ${p.inacc} inaccuracies, ${p.mist} mistakes, ${p.blund} blunders, avg win% lost per move ${(p.lost / p.moves).toFixed(2)}`);
    out.push(`Missed forced mates: ${missedMates}`, "", "Openings (W/D/L):");
    for (const [k, o] of Object.entries(openings).sort((a, b) => b[1].n - a[1].n)) out.push(`  ${k}: ${o.w}/${o.d}/${o.l}`);
    if (worst.length) out.push("", "Blunders:", ...worst.slice(0, 25).map((w) => "  " + w));
    return text(out.join("\n"));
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
