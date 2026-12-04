// Coach conversations, saved per game in data/chats/<game>.json so they survive restarts.
// A chat is one running log; "new conversation" only adds a divider and drops the Claude session,
// so older answers stay visible but are no longer in Claude's context.

import { join } from "node:path";
import { mkdir, unlink } from "node:fs/promises";
import { DATA_DIR } from "./config.ts";

export type ChatEntry =
  | { role: "user"; text: string; at: string }
  | { role: "assistant"; text: string; tools: string[]; error?: string; at: string }
  | { role: "divider"; at: string };

export interface Chat {
  /** Claude Code session of the current conversation (resumed with --resume). */
  sessionId?: string;
  entries: ChatEntry[];
}

const CHATS_DIR = join(DATA_DIR, "chats");
const file = (gameId: string) => join(CHATS_DIR, gameId.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json");

export async function loadChat(gameId: string): Promise<Chat> {
  const f = Bun.file(file(gameId));
  return (await f.exists()) ? await f.json() : { entries: [] };
}

export async function saveChat(gameId: string, chat: Chat) {
  await mkdir(CHATS_DIR, { recursive: true });
  await Bun.write(file(gameId), JSON.stringify(chat, null, 2));
}

/** Start a new conversation: forget the session and mark the break in the log. */
export async function resetChat(gameId: string): Promise<Chat> {
  const chat = await loadChat(gameId);
  delete chat.sessionId;
  const last = chat.entries.at(-1);
  if (last && last.role !== "divider") chat.entries.push({ role: "divider", at: new Date().toISOString() });
  await saveChat(gameId, chat);
  return chat;
}

export async function deleteChat(gameId: string) {
  await unlink(file(gameId)).catch(() => {});
}
