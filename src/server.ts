#!/usr/bin/env bun
// Local web UI + JSON API.  Run: bun run dev   (http://localhost:3737)

import index from "../web/index.html";
import { loadConfig, saveConfig, ensureDataDirs, publicConfig, type Config } from "./core/config.ts";
import { getGame, importPgn, listGames, refreshGames, userColor } from "./core/games.ts";
import { analysePosition, getOrAnalyse, loadAnalysis } from "./core/analysis.ts";
import { getEngine, shutdownEngines } from "./core/engine.ts";
import { gameHeader, moveDetail, moveLabel, reviewText } from "./core/report.ts";
import { askClaude, claudeAvailable } from "./claude.ts";
import { deleteChat, loadChat, resetChat, saveChat, type Chat, type ChatEntry } from "./core/chats.ts";
import { checkPosition, createStudy, deleteStudy, listStudies, loadStudy, studyText, updateStudy } from "./core/studies.ts";
import { createReport, describeFilter, listReports, loadReport, reportText, selectGames, type ReportFilter } from "./core/reports.ts";

await ensureDataDirs();
const PORT = Number(process.env.PORT ?? 3737);

const json = (data: unknown, status = 200) => Response.json(data, { status });
const id = (req: { params: { id: string } }) => decodeURIComponent(req.params.id);

function parseFilter(body: any): ReportFilter {
  const f: ReportFilter = { count: Math.max(1, Math.min(200, Math.round(Number(body?.count) || 20))) };
  if (["lichess", "chesscom", "pgn"].includes(body?.source)) f.source = body.source;
  if (typeof body?.speed === "string" && body.speed) f.speed = body.speed;
  if (body?.color === "white" || body?.color === "black") f.color = body.color;
  return f;
}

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

/** Ask Claude in the chat stored under `key`, streaming the answer and saving both sides of the exchange. */
async function streamAnswer(req: Request, key: string, chat: Chat, question: string, prompt: string): Promise<Response> {
  chat.entries.push({ role: "user", text: question, at: new Date().toISOString() });
  await saveChat(key, chat);

  // The answer is collected here too and saved when it ends, even if the page was closed meanwhile.
  const reply: Extract<ChatEntry, { role: "assistant" }> = { role: "assistant", text: "", tools: [], at: "" };
  return sse(async (send) => {
    try {
      for await (const ev of askClaude(prompt, { sessionId: chat.sessionId, signal: req.signal })) {
        if (ev.type === "session") chat.sessionId = ev.sessionId;
        else if (ev.type === "text") reply.text += ev.text;
        else if (ev.type === "tool") reply.tools.push(ev.name);
        else if (ev.type === "done") {
          if (ev.sessionId) chat.sessionId = ev.sessionId;
          if (ev.error) reply.error = ev.error;
        }
        send(ev.type, ev);
      }
    } catch (e) {
      reply.error = (e as Error).message;
      throw e;
    } finally {
      if (req.signal.aborted && !reply.error) reply.error = "Interrupted (the page was closed).";
      reply.at = new Date().toISOString();
      chat.entries.push(reply);
      await saveChat(key, chat);
    }
  });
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
        return json({ config: publicConfig(config), engine, engineError, claude: claudeAvailable() });
      },
    },

    "/api/config": {
      async PUT(req) {
        const body = (await req.json()) as Partial<Config>;
        const allowed: (keyof Config)[] = ["lichessUser", "chesscomUser", "depth", "batchDepth", "claudeModel"];
        const patch: Partial<Config> = {};
        for (const k of allowed) if (k in body) (patch as any)[k] = body[k];
        // The token is write-only: empty keeps the stored one, "-" removes it.
        if (typeof body.lichessToken === "string" && body.lichessToken.trim()) patch.lichessToken = body.lichessToken.trim() === "-" ? "" : body.lichessToken.trim();
        if (patch.depth !== undefined) patch.depth = Math.max(8, Math.min(30, Number(patch.depth) || 16));
        if (patch.batchDepth !== undefined) patch.batchDepth = Math.max(8, Math.min(30, Number(patch.batchDepth) || 12));
        return json(publicConfig(await saveConfig(patch)));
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

    "/api/games/:id/chat": {
      async GET(req) {
        return json(await loadChat(id(req)));
      },
      // "New conversation": keeps the log, drops Claude's context.
      async DELETE(req) {
        return json(await resetChat(id(req)));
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

    "/api/reports": {
      async GET() {
        return json(await listReports());
      },
      // Analyse whatever is missing (can take a while), then build and save the report.
      async POST(req) {
        const f = parseFilter(await req.json());
        return sse(async (send) => {
          const r = await createReport(f, (p) => send("progress", p));
          send("done", r);
        });
      },
    },

    "/api/reports/preview": {
      // How many games a filter picks, and how many of them still need the engine.
      async POST(req) {
        const picked = await selectGames(parseFilter(await req.json()));
        const missing = (await Promise.all(picked.map(({ game }) => loadAnalysis(game.id)))).filter((a) => !a).length;
        return json({ games: picked.length, missing });
      },
    },

    "/api/reports/:id": {
      async GET(req) {
        const r = await loadReport(id(req));
        return r ? json({ ...r, title: describeFilter(r.filter) }) : json({ error: "not found" }, 404);
      },
    },

    "/api/reports/:id/chat": {
      async GET(req) {
        return json(await loadChat(`report:${id(req)}`));
      },
      async DELETE(req) {
        return json(await resetChat(`report:${id(req)}`));
      },
    },

    "/api/studies": {
      async GET() {
        return json(await listStudies());
      },
      async POST(req) {
        try {
          return json(await createStudy((await req.json()) as any));
        } catch (e) {
          return json({ error: (e as Error).message }, 400);
        }
      },
    },

    "/api/studies/:id": {
      async GET(req) {
        const s = await loadStudy(id(req));
        return s ? json(s) : json({ error: "not found" }, 404);
      },
      async PUT(req) {
        const s = await updateStudy(id(req), (await req.json()) as any);
        return s ? json(s) : json({ error: "not found" }, 404);
      },
      async DELETE(req) {
        await deleteStudy(id(req));
        await deleteChat(`study:${id(req)}`);
        return json({ ok: true });
      },
    },

    "/api/studies/:id/chat": {
      async GET(req) {
        return json(await loadChat(`study:${id(req)}`));
      },
      async DELETE(req) {
        return json(await resetChat(`study:${id(req)}`));
      },
    },

    "/api/position/check": {
      async POST(req) {
        const { fen } = (await req.json()) as { fen: string };
        return json({ error: checkPosition(String(fen ?? "")) });
      },
    },

    "/api/eval": {
      async POST(req) {
        const { fen, multipv = 3, depth = 20 } = (await req.json()) as { fen: string; multipv?: number; depth?: number };
        // A position Stockfish can't handle (no king, side not to move in check…) could hang or crash it.
        const bad = checkPosition(String(fen ?? ""));
        if (bad) return json({ error: bad }, 400);
        // Only the latest position matters: cut short whatever search is running.
        (await getEngine("interactive")).stop();
        return json({ fen, lines: await analysePosition(fen, { multipv, depth, purpose: "interactive" }) });
      },
    },

    "/api/ask": {
      async POST(req) {
        const body = (await req.json()) as {
          gameId?: string;
          reportId?: string;
          studyId?: string;
          question: string;
          ply?: number;
          variation?: { fromPly: number; moves: string[]; fen: string };
        };
        if (!claudeAvailable()) return json({ error: "The `claude` CLI was not found on PATH." }, 500);
        if (body.reportId) {
          const r = await loadReport(body.reportId);
          if (!r) return json({ error: "not found" }, 404);
          const key = `report:${r.id}`;
          const chat = await loadChat(key);
          const parts: string[] = [];
          if (!chat.sessionId)
            parts.push(
              "The user is looking at a report of patterns across several of their recent games (no board is shown). Only the user's own play matters here.",
              "Game ids and plies below can be passed to get_move / get_game_review for more detail.",
              "",
              await reportText(r),
            );
          parts.push("", `User's question: ${body.question}`);
          return streamAnswer(req, key, chat, body.question, parts.join("\n"));
        }
        if (body.studyId) {
          const s = await loadStudy(body.studyId);
          if (!s) return json({ error: "not found" }, 404);
          const key = `study:${s.id}`;
          const chat = await loadChat(key);
          const context = studyText(s, { first: !chat.sessionId, ply: body.ply, variation: body.variation });
          return streamAnswer(req, key, chat, body.question, `${context}\n\nUser's question: ${body.question}`);
        }
        const g = body.gameId ? await getGame(body.gameId) : undefined;
        if (!g) return json({ error: "not found" }, 404);
        const cfg = await loadConfig();
        const a = await loadAnalysis(g.id);
        const chat = await loadChat(g.id);

        const parts: string[] = [];
        if (!chat.sessionId) {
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
        return streamAnswer(req, g.id, chat, body.question, parts.join("\n"));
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
