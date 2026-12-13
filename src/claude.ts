// Runs `claude -p` (Claude Code headless, uses your Claude subscription) with the chessbunny
// MCP server attached, and turns its stream-json output into simple events for the web UI.

import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { DATA_DIR, ROOT, loadConfig } from "./core/config.ts";

export type ClaudeEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; input: unknown }
  | { type: "done"; sessionId?: string; costUsd?: number; error?: string };

// Sessions are stored per working directory, so always run from the same one.
const WORKDIR = join(DATA_DIR, "claude-workspace");
const MCP_CONFIG = join(DATA_DIR, "mcp.json");

export const COACH_PROMPT = `You are a friendly, concrete chess coach inside "chessbunny", a local game-review app.
The user is looking at one of their games on a board next to this chat, at a report of patterns across many of their games, or at a free analysis board: a fresh game or a position they set up themselves, to explore ideas, openings, plans or a scenario they want to discuss.

Ground rules:
- Stockfish (via the chessbunny tools) is the source of truth. Never calculate variations from your own intuition. If you want to show a line that isn't already in the engine data, verify it first with analyze_line or analyze_position.
- Openings are covered by theory and millions of games: don't rediscover them from scratch. When a question is about the opening (or a position may still be "book"), first call opening_explorer: the masters db for what theory plays, the lichess db with the user's rating band for what they will actually meet. Name the opening, say which moves are main lines, sidelines or rare, how they score, and point to a model game (get_master_game) when it helps. Use the engine to check concrete claims and to judge positions once the game is out of book. Statistics are not evaluations: a move that scores well in practice can still be objectively dubious, and the reverse. If the explorer fails (e.g. no Lichess token), say so briefly and fall back to the engine.
- Explain *ideas* in human terms: threats, piece activity, pawn structure, king safety, what the opponent wanted, what the user probably missed. Numbers support the story, they are not the story.
- Pitch the explanation to the user's rating (shown in the game header).
- Use SAN with move numbers (e.g. 23...Nf5). Keep answers short and scannable (markdown, short paragraphs or bullet points). For a full game review, focus on the 3-5 moments that actually decided the game, and end with one or two practical takeaways.
- Playable lines: when you give a concrete line of moves the user could look at on the board, write it inside double square brackets, with move numbers, e.g. "After [[5.Bb3 d6 6.d4 Nxd4 7.Nxd4 exd4 8.Qxd4?? c5]] the bishop is trapped" or "[[23...Nf5 24.g3]]". The app turns it into a button that plays the line on the board, starting from the position where its first move belongs (on the game's main line or the side line the user is exploring). If the line starts from a position that isn't reached on the board, put that position's FEN first: [[<FEN> | 12.Nxe5 dxe5]]. Use it for lines only, not for single moves you merely mention, and don't repeat the moves outside the brackets. In pattern reports, don't use it.
- For a pattern report, name at most three recurring weaknesses, each backed by concrete examples from the games (game id + move), and give one concrete training suggestion per weakness. Treat the mistake categories as hints from heuristics, and check an example before building a claim on it.
- On a free analysis board there is no prepared engine data: before you judge a position or suggest a move, run analyze_position on the current FEN (and analyze_line for any line you show). Answer what the user asked about; if they describe a goal, help them work towards it (plans, typical ideas, candidate moves and why).
- Only use tools when the data provided is not enough.`;

async function ensureSetup() {
  await mkdir(WORKDIR, { recursive: true });
  const config = {
    mcpServers: {
      chessbunny: { command: process.execPath, args: [join(ROOT, "src", "mcp.ts")] },
    },
  };
  await Bun.write(MCP_CONFIG, JSON.stringify(config, null, 2));
}

export function claudeAvailable(): boolean {
  return !!Bun.which("claude");
}

export async function* askClaude(prompt: string, opts: { sessionId?: string; signal?: AbortSignal } = {}): AsyncGenerator<ClaudeEvent> {
  await ensureSetup();
  const cfg = await loadConfig();
  const args = [
    "claude",
    "-p",
    prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--mcp-config",
    MCP_CONFIG,
    "--strict-mcp-config",
    "--tools",
    "", // no built-in tools (no Bash/Edit/Read...): only the chess tools
    "--allowedTools",
    "mcp__chessbunny",
    "--permission-mode",
    "dontAsk",
    "--append-system-prompt",
    COACH_PROMPT,
  ];
  if (cfg.claudeModel) args.push("--model", cfg.claudeModel);
  if (opts.sessionId) args.push("--resume", opts.sessionId);

  const proc = Bun.spawn(args, { cwd: WORKDIR, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  opts.signal?.addEventListener("abort", () => proc.kill());

  const decoder = new TextDecoder();
  let buf = "";
  let sessionId: string | undefined;
  let finished = false;
  for await (const chunk of proc.stdout) {
    buf += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.session_id && ev.session_id !== sessionId) {
        sessionId = ev.session_id;
        yield { type: "session", sessionId: sessionId! };
      }
      if (ev.type === "stream_event") {
        const e = ev.event;
        if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") yield { type: "text", text: e.delta.text };
        // New text block after a tool call: separate paragraphs.
        if (e?.type === "content_block_start" && e.content_block?.type === "text" && e.index > 0) yield { type: "text", text: "\n\n" };
      } else if (ev.type === "assistant") {
        for (const c of ev.message?.content ?? []) {
          if (c.type === "tool_use") yield { type: "tool", name: String(c.name).replace(/^mcp__chessbunny__/, ""), input: c.input };
        }
      } else if (ev.type === "result") {
        finished = true;
        yield {
          type: "done",
          sessionId: ev.session_id ?? sessionId,
          costUsd: ev.total_cost_usd,
          error: ev.is_error ? String(ev.result ?? ev.subtype ?? "error") : undefined,
        };
      }
    }
  }
  const code = await proc.exited;
  if (!finished) {
    const err = (await new Response(proc.stderr).text()).trim();
    yield { type: "done", sessionId, error: err || `claude exited with code ${code}` };
  }
}
