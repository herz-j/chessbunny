#!/usr/bin/env bun
// Local web UI + JSON API.  Run: bun run dev   (http://localhost:3737)

import index from "../web/index.html";
import { Chess } from "chess.js";
import { loadConfig, saveConfig, ensureDataDirs, type Config } from "./core/config.ts";
import { getGame, importPgn, listGames, refreshGames, userColor } from "./core/games.ts";
import { analysePosition, getOrAnalyse, loadAnalysis } from "./core/analysis.ts";
import { getEngine, shutdownEngines } from "./core/engine.ts";
import { gameHeader, moveDetail, moveLabel, reviewText } from "./core/report.ts";
import { askClaude, claudeAvailable } from "./claude.ts";

await ensureDataDirs();
const PORT = Number(process.env.PORT ?? 3737);

const json = (data: unknown, status = 200) => Response.json(data, { status });
const id = (req: { params: { id: string } }) => decodeURIComponent(req.params.id);

/** Server-sent events from an async generator of JSON payloads. */
function sse(gen: (send: (event: string, data: unknown) => void) => Promise<void>): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (event: string, data: unknown) => {
        try {
          ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {}
      };
      try {
        await gen(send);
      } catch (e) {
        send("error", { message: (e as Error).message });
      }
      try {
        ctrl.close();
      } catch {}
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1", // local only
  idleTimeout: 255, // analysis / Claude streams can be quiet for a while
  development: process.env.NODE_ENV !== "production" && { hmr: true, console: true },
  routes: {
    "/": index,

    "/api/state": {
      async GET() {
        const config = await loadConfig();
        let engine: string | null = null;
        let engineError: string | null = null;
        try {
          engine = (await getEngine("interactive")).name;
        } catch (e) {
          engineError = (e as Error).message;
        }
        return json({ config, engine, engineError, claude: claudeAvailable() });
      },
    },

    "/api/config": {
      async PUT(req) {
        const body = (await req.json()) as Partial<Config>;
        const allowed: (keyof Config)[] = ["lichessUser", "chesscomUser", "depth", "claudeModel"];
        const patch: Partial<Config> = {};
        for (const k of allowed) if (k in body) (patch as any)[k] = body[k];
        if (patch.depth !== undefined) patch.depth = Math.max(8, Math.min(30, Number(patch.depth) || 16));
        return json(await saveConfig(patch));
      },
    },

    "/api/games": {
      async GET() {
        const cfg = await loadConfig();
        const games = await listGames();
        const out = await Promise.all(
          games.map(async ({ pgn, ...g }) => {
            const a = await loadAnalysis(g.id);
            return { ...g, userColor: userColor({ ...g, pgn }, cfg), summary: a?.summary ?? null };
          }),
        );
        return json(out);
      },
    },

    "/api/games/refresh": {
      async POST() {
        return json(await refreshGames(50));
      },
    },

    "/api/games/import": {
      async POST(req) {
        const { pgn } = (await req.json()) as { pgn: string };
        try {
          return json(await importPgn(pgn));
        } catch (e) {
          return json({ error: `Invalid PGN: ${(e as Error).message}` }, 400);
        }
      },
    },

    "/api/games/:id": {
      async GET(req) {
        const g = await getGame(id(req));
        if (!g) return json({ error: "not found" }, 404);
        const cfg = await loadConfig();
        return json({ game: g, userColor: userColor(g, cfg), analysis: await loadAnalysis(g.id) });
      },
    },

    "/api/games/:id/analyse": {
      async GET(req) {
        const g = await getGame(id(req));
        if (!g) return json({ error: "not found" }, 404);
        const force = new URL(req.url).searchParams.get("force") === "1";
        return sse(async (send) => {
          const a = await getOrAnalyse(g, (done, total) => send("progress", { done, total }), { force });
          send("done", a);
        });
      },
    },

    "/api/eval": {
      async POST(req) {
        const { fen, multipv = 3, depth = 20 } = (await req.json()) as { fen: string; multipv?: number; depth?: number };
        try {
          new Chess(fen);
        } catch (e) {
          return json({ error: (e as Error).message }, 400);
        }
        // Only the latest position matters: cut short whatever search is running.
        (await getEngine("interactive")).stop();
        return json({ fen, lines: await analysePosition(fen, { multipv, depth, purpose: "interactive" }) });
      },
    },

    "/api/ask": {
      async POST(req) {
        const body = (await req.json()) as {
          gameId: string;
          question: string;
          ply?: number;
          sessionId?: string;
          variation?: { fromPly: number; moves: string[]; fen: string };
        };
        const g = await getGame(body.gameId);
        if (!g) return json({ error: "not found" }, 404);
        if (!claudeAvailable()) return json({ error: "The `claude` CLI was not found on PATH." }, 500);
        const cfg = await loadConfig();
        const a = await loadAnalysis(g.id);

        const parts: string[] = [];
        if (!body.sessionId) {
          parts.push(a ? reviewText(g, a, cfg) : `${gameHeader(g, cfg)}\n(Not analysed yet. Call get_game_review to analyse.)`);
          parts.push("", "PGN:", g.pgn.replace(/\{[^}]*\}/g, "").replace(/\s+/g, " ").slice(0, 6000));
        }
        const m = body.ply && a ? a.moves[body.ply - 1] : undefined;
        if (body.variation?.moves.length) {
          const base = body.variation.fromPly > 0 && a ? a.moves[body.variation.fromPly - 1] : undefined;
          parts.push(
            "",
            `The user is exploring a side line on the board: after ${base ? moveLabel(base) : "the start position"} they tried ${body.variation.moves.join(" ")} instead of the game continuation.`,
            `Current board FEN: ${body.variation.fen}`,
          );
        } else if (m) {
          parts.push("", `The board currently shows the position after ${moveLabel(m)} (ply ${m.ply}, FEN ${m.fenAfter}).`, "Engine data for that move:", moveDetail(m));
        } else if (body.ply === 0) {
          parts.push("", "The board shows the starting position.");
        }
        parts.push("", `User's question: ${body.question}`);
        const prompt = parts.join("\n");

        return sse(async (send) => {
          for await (const ev of askClaude(prompt, { sessionId: body.sessionId, signal: req.signal })) send(ev.type, ev);
        });
      },
    },
  },
  fetch() {
    return new Response("Not found", { status: 404 });
  },
});

console.log(`chessbunny running at ${server.url}`);

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    shutdownEngines();
    process.exit(0);
  });
