// Minimal UCI client for a local Stockfish binary.
// One Engine = one Stockfish process. Searches are queued and run one at a time.

import type { Subprocess } from "bun";
import { loadConfig } from "./config.ts";

/**
 * Score from White's point of view. mate > 0 means White mates in N.
 * mate === 0 marks a finished checkmate; `winner` says who delivered it.
 */
export type Score = { cp: number; mate?: undefined } | { mate: number; cp?: undefined; winner?: "w" | "b" };

export interface EngineLine {
  multipv: number;
  depth: number;
  score: Score; // White POV
  pv: string[]; // UCI moves
}

export interface SearchOptions {
  depth?: number;
  movetime?: number; // ms; with depth, acts as a time cap
  multipv?: number;
}

type LineListener = (line: string) => void;

export class Engine {
  private proc: Subprocess<"pipe", "pipe", "inherit"> | null = null;
  private listeners = new Set<LineListener>();
  private queue: Promise<unknown> = Promise.resolve();
  private currentMultiPv = 1;
  private searching = false;
  name = "Stockfish";

  constructor(
    private path: string,
    private threads: number,
    private hashMb: number,
  ) {}

  private send(cmd: string) {
    if (!this.proc) throw new Error("engine not started");
    this.proc.stdin.write(cmd + "\n");
    this.proc.stdin.flush();
  }

  private waitFor(predicate: (line: string) => boolean): Promise<string> {
    return new Promise((resolve) => {
      const l: LineListener = (line) => {
        if (predicate(line)) {
          this.listeners.delete(l);
          resolve(line);
        }
      };
      this.listeners.add(l);
    });
  }

  private async readLoop() {
    const proc = this.proc!;
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) for (const l of [...this.listeners]) l(line);
      }
    }
    this.proc = null;
  }

  async start() {
    if (this.proc) return;
    this.proc = Bun.spawn([this.path], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    void this.readLoop();
    // Register both waiters before sending: Stockfish emits everything in one chunk.
    const idName = this.waitFor((l) => l.startsWith("id name "));
    const uciok = this.waitFor((l) => l === "uciok");
    this.send("uci");
    this.name = (await idName).slice("id name ".length);
    await uciok;
    this.send(`setoption name Threads value ${this.threads}`);
    this.send(`setoption name Hash value ${this.hashMb}`);
    this.send("setoption name MultiPV value 1");
    this.currentMultiPv = 1;
    await this.ready();
  }

  private async ready() {
    const p = this.waitFor((l) => l === "readyok");
    this.send("isready");
    await p;
  }

  /** Clear hash between unrelated games. */
  newGame(): Promise<void> {
    return this.enqueue(async () => {
      await this.start();
      this.send("ucinewgame");
      await this.ready();
    });
  }

  /** Ask a running search to finish early (its result is still returned). */
  stop() {
    if (this.searching && this.proc) this.send("stop");
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  analyse(fen: string, opts: SearchOptions = {}): Promise<EngineLine[]> {
    return this.enqueue(async () => {
      await this.start();
      const multipv = Math.max(1, Math.min(5, opts.multipv ?? 1));
      if (multipv !== this.currentMultiPv) {
        this.send(`setoption name MultiPV value ${multipv}`);
        this.currentMultiPv = multipv;
        await this.ready();
      }
      const whiteToMove = fen.split(" ")[1] !== "b";
      const lines = new Map<number, EngineLine>();
      const onInfo: LineListener = (line) => {
        if (!line.startsWith("info ") || !line.includes(" pv ")) return;
        if (line.includes(" lowerbound") || line.includes(" upperbound")) return;
        const parsed = parseInfo(line, whiteToMove);
        if (parsed) lines.set(parsed.multipv, parsed);
      };
      this.listeners.add(onInfo);
      const done = this.waitFor((l) => l.startsWith("bestmove"));
      this.send(`position fen ${fen}`);
      // depth and movetime may be combined: the search stops at whichever limit is hit first.
      let go = "go";
      if (opts.depth || !opts.movetime) go += ` depth ${opts.depth ?? 18}`;
      if (opts.movetime) go += ` movetime ${opts.movetime}`;
      this.searching = true;
      this.send(go);
      try {
        await done;
      } finally {
        this.searching = false;
        this.listeners.delete(onInfo);
      }
      return [...lines.values()].sort((a, b) => a.multipv - b.multipv);
    });
  }

  quit() {
    if (this.proc) {
      try {
        this.send("quit");
      } catch {}
      this.proc.kill();
      this.proc = null;
    }
  }
}

function parseInfo(line: string, whiteToMove: boolean): EngineLine | null {
  const t = line.split(" ");
  let depth = 0;
  let multipv = 1;
  let score: Score | null = null;
  let pv: string[] = [];
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case "depth":
        depth = Number(t[++i]);
        break;
      case "multipv":
        multipv = Number(t[++i]);
        break;
      case "score": {
        const kind = t[++i];
        const v = Number(t[++i]);
        const sign = whiteToMove ? 1 : -1;
        score = kind === "mate" ? { mate: v * sign } : { cp: v * sign };
        break;
      }
      case "pv":
        pv = t.slice(i + 1);
        i = t.length;
        break;
    }
  }
  if (!score || pv.length === 0) return null;
  return { multipv, depth, score, pv };
}

const engines = new Map<string, Engine>();

/** Shared engine per purpose, so batch analysis doesn't block interactive lookups. */
export async function getEngine(purpose: "batch" | "interactive" = "batch"): Promise<Engine> {
  let e = engines.get(purpose);
  if (!e) {
    const cfg = await loadConfig();
    e = new Engine(cfg.stockfishPath, cfg.threads, cfg.hashMb);
    engines.set(purpose, e);
    await e.start();
  }
  return e;
}

export function shutdownEngines() {
  for (const e of engines.values()) e.quit();
  engines.clear();
}
