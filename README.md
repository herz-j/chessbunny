# chessbunny ♞

A local, private alternative to AI game-review sites. **Stockfish** does all the calculating, and **Claude** (through your Claude Code subscription, no API key needed) explains it like a coach.

- Pull your games from **Lichess** and **Chess.com**, or import PGN files
- Full Stockfish review: accuracy, inaccuracies (?!), mistakes (?) and blunders (??), an eval graph, the best move, and the line that punishes each mistake
- Board UI: step through the game, drag pieces to try side lines, live multi-line engine
- **Analysis boards**: start a fresh game, paste a FEN, set up any position with the piece editor, or click *Analyse from here* in a game, then play through ideas with a live engine and discuss them with the coach
- **Coach chat** next to the board, which runs `claude -p` with chessbunny's chess tools
- **MCP server**, so you can also talk about your games directly in Claude Code (or Claude Desktop)

## Requirements

- [Bun](https://bun.sh) ≥ 1.2
- Stockfish on your `PATH` (`sudo dnf install stockfish` / `apt install stockfish`), or set `STOCKFISH_PATH`
- [Claude Code](https://claude.com/claude-code), logged in (`claude`), for the coach

## Run the web UI

```sh
bun install
bun run dev        # http://localhost:3737
```

Open **Settings**, enter your Lichess and/or Chess.com username, then click **Fetch games**.
Opening a game starts the Stockfish review automatically. Results are cached in `data/analysis/`.

To explore your own ideas, open **☰ → New board…** (or press `n`). Analysis boards are listed under **☰ → Boards** and saved in `data/studies/`.
On a board, moves played at the end extend the main line; a different move earlier starts a side line, which **Make main line** keeps.

Keys: `n` new analysis board, `←` `→` step through moves, `↑` `↓` jump to the start or end, `f` flips the board, `Esc` leaves a side line.

## Use it from Claude Code (MCP)

Inside this folder, Claude Code picks up the server from `.mcp.json` automatically. To use it from anywhere:

```sh
claude mcp add --scope user chessbunny -- bun /absolute/path/to/chessbunny/src/mcp.ts
```

Then ask things like *"review my last chess.com game"* or *"what are my recurring weaknesses over my last 20 games?"*

| Tool | What it does |
| --- | --- |
| `list_games` | Lists your stored games (`refresh: true` downloads new ones) |
| `get_game_review` | Full review: accuracy, key moments, all moves with evals |
| `get_move` | One move in detail, plus a deeper multi-line look at the alternatives |
| `analyze_position` | Top engine lines for any FEN |
| `analyze_line` | Plays a sequence of moves and evaluates after each one, to check "what if" ideas |
| `analyze_pgn` | Imports a pasted PGN and reviews it |
| `get_player_stats` | Patterns across your analysed games: per-phase errors, openings, blunders |
| `opening_explorer` | Opening theory and statistics from the Lichess Opening Explorer (masters, Lichess by rating, or one player's games) |
| `get_master_game` | PGN of a game from the masters database |

The masters database works as is. The Lichess and player databases need a personal Lichess API token (no scopes): create one at [lichess.org/account/oauth/token](https://lichess.org/account/oauth/token) and enter it in **Settings**, or set `LICHESS_TOKEN`. Answers are cached in `data/explorer/`.

## How it works

```
src/core/engine.ts     UCI client for the Stockfish binary
src/core/analysis.ts   game review (Lichess win% model for classification and accuracy)
src/core/games.ts      Lichess and Chess.com APIs, PGN import, local store (data/games.json)
src/core/report.ts     compact text versions of reviews for Claude
src/core/explorer.ts   Lichess Opening Explorer client (cached)
src/core/studies.ts    analysis boards (custom positions + main line) and their coach context
src/mcp.ts             MCP server (stdio)
src/claude.ts          runs `claude -p` with the MCP server, and streams the answer
src/server.ts          Bun web server and API
web/                   UI (chessground board, chess.js)
```

Everything runs locally. The web server only listens on 127.0.0.1. The coach can use only the chess tools: no shell or file access.

## Speed tip

Distribution packages of Stockfish are often generic builds. The official binaries from
[stockfishchess.org](https://stockfishchess.org/download/) built for your CPU (e.g. `avx2` or `vnni512`) are several times faster.
Since Stockfish 19 there is one `linux-x86-64-universal` build, which picks the best instruction set for your CPU at runtime.
Put the binary at `engines/stockfish` and it's used automatically, or point `STOCKFISH_PATH` (or `"stockfishPath"` in `data/config.json`) at it.

## License

GPL-3.0-or-later (chessground is GPL-3.0).
