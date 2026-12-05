import {
  chatSummary, foldHistorySearch, validChatId as validId, validChatRunId as validRunId,
  type ChatContext, type ChatRecord, type ChatSummary, type HistoryDatabase, type SavedMessage,
} from "../history.ts";
import { recoverWorkoutAvatarPreview } from "./chat.ts";

export const CHAT_HISTORY_LIMIT = 4_000_000;
export type { ChatSummary } from "../history.ts";

const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

export class ChatHistoryInputError extends Error {}

export class ChatHistory {
  constructor(private readonly history: HistoryDatabase, private readonly onSave?: (chat: ChatSummary) => void) {}

  private read(id: string): ChatRecord | undefined {
    if (!validId(id)) return;
    const row = this.history.db.prepare("SELECT record FROM chats WHERE id = ?").get(id);
    if (row) return JSON.parse(row.record as string) as ChatRecord;
  }

  list(search = ""): ChatSummary[] {
    const query = foldHistorySearch(search.trim().slice(0, 160));
    const db = this.history.db;
    const rows = query ? db.prepare(`SELECT summary FROM chats WHERE
      instr(history_fold(json_extract(summary, '$.title')), ?) > 0 OR EXISTS (
        SELECT 1 FROM json_each(chats.record, '$.messages') AS message
        WHERE instr(history_fold(json_extract(message.value, '$.content')), ?) > 0
      ) ORDER BY updated_at DESC, id LIMIT 100`).all(query, query) : db.prepare("SELECT summary FROM chats ORDER BY updated_at DESC, id").all();
    return rows.map(({ summary }) => JSON.parse(summary as string) as ChatSummary);
  }

  get(id: string) {
    const chat = this.read(id);
    if (!chat) return;
    const { removed: _removed, messages, ...visible } = chat;
    return { ...visible, messages: messages.map((message) => {
      if (message.role !== "assistant" || message.preview || typeof message.content !== "string") return message;
      const preview = recoverWorkoutAvatarPreview(message.content);
      return preview ? { ...message, preview } : message;
    }) };
  }

  earlierContext(id: unknown, runId: unknown, firstRecentId: unknown) {
    if (!validId(id) || !validId(firstRecentId)) return;
    const chat = this.read(id);
    const relevant = chat?.messages.filter((message) => (message.runId ?? null) === (runId ?? null) && typeof message.content === "string") ?? [];
    const boundary = relevant.findIndex((message) => message.id === firstRecentId);
    if (boundary <= 0) return;
    const earlier = relevant.slice(0, boundary);
    // Keep the original goal plus the most recent information beyond the live context window.
    return [...earlier.slice(0, 2), ...earlier.slice(Math.max(2, earlier.length - 8))]
      .map(({ role, content }) => ({ role, content: content!.slice(0, 800) }));
  }

  save(id: string, input: unknown): ChatSummary {
    const patch = object(input);
    if (!validId(id) || !patch || !Array.isArray(patch.messages) || patch.messages.length > 40 ||
        (patch.removed !== undefined && (!Array.isArray(patch.removed) || patch.removed.length > 40 || !patch.removed.every(validId)))) {
      throw new ChatHistoryInputError("Invalid chat history update");
    }
    const incoming: SavedMessage[] = patch.messages.map((value) => {
      const message = object(value);
      if (!message || !validId(message.id) || (message.role !== "user" && message.role !== "assistant") ||
          (typeof message.content !== "string" && (message.role !== "assistant" || !object(message.failure)))) {
        throw new ChatHistoryInputError("Invalid message in chat history");
      }
      return message as SavedMessage;
    });
    const { saved, changed } = this.history.transaction((db) => {
      const prior = this.read(id);
      const chat = this.merge(id, patch, incoming, prior);
      if (chat === prior) return { saved: chatSummary(chat), changed: false };
      return { saved: this.history.saveChat(db, chat), changed: true };
    });
    if (changed) this.onSave?.(saved);
    return saved;
  }

  private merge(id: string, patch: Record<string, unknown>, incoming: SavedMessage[], prior?: ChatRecord): ChatRecord {
    const context = prior && patch.preserveContext === true ? undefined : object(patch.context);
    const selected: ChatContext = context ? {
      target: typeof context.target === "string" ? context.target.slice(0, 255) : "",
      provider: context.provider === "claude" || context.provider === "codex" ? context.provider : "",
      runId: validRunId(context.runId) ? context.runId : null,
    } : prior?.context ?? { target: "", provider: "", runId: null };

    const removed = new Set(prior?.removed ?? []);
    const messages = new Map((prior?.messages ?? []).map((message) => [message.id, message]));
    for (const message of incoming) if (!removed.has(message.id) && !messages.has(message.id)) messages.set(message.id, message);
    for (const messageId of (patch.removed as string[] | undefined) ?? []) {
      if (messages.get(messageId)?.failure) {
        removed.add(messageId);
        messages.delete(messageId);
      }
    }
    const timeline = [...messages.values()];
    const linkedTitle = timeline.find(({ runTitle }) => typeof runTitle === "string")?.runTitle;
    const opening = timeline.find((message) => message.role === "user")?.content ?? (typeof linkedTitle === "string" ? linkedTitle : "");
    const title = opening.replace(/\s+/g, " ").trim().slice(0, 85) || "New chat";
    if (prior && incoming.every((message) => prior.messages.some((entry) => entry.id === message.id) || removed.has(message.id)) &&
        timeline.length === prior.messages.length && JSON.stringify(prior.context) === JSON.stringify(selected)) return prior;
    const now = new Date().toISOString();
    return { id, title, context: selected, messages: timeline, removed: [...removed], createdAt: prior?.createdAt ?? now,
      updatedAt: now, messageCount: timeline.length };
  }
}
