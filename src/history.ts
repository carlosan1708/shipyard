import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;
const LOCK_WAIT_MS = 15_000;
const RUN_ID = /^[\w-]+$/;
const CHAT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const validChatId = (value: unknown): value is string => typeof value === "string" && CHAT_ID.test(value);
export const validChatRunId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,160}$/.test(value);

export interface SavedMessage extends Record<string, unknown> {
  id: string;
  role: "user" | "assistant";
  content?: string;
}

export interface ChatContext {
  target: string;
  provider: "claude" | "codex" | "";
  runId: string | null;
}

export interface ChatSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  runIds: string[];
}

export interface ChatRecord extends Omit<ChatSummary, "runIds"> {
  context: ChatContext;
  messages: SavedMessage[];
  removed: string[];
}

export function chatSummary({ messages, context, removed: _removed, ...fields }: ChatRecord): ChatSummary {
  return { ...fields, runIds: [...new Set([context.runId, ...messages.map(({ runId }) => runId)].filter(validChatRunId))] };
}

export const foldHistorySearch = (text: string): string => text.normalize("NFC").toLowerCase();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalFile(file: string): string | undefined {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function legacyEntries(path: string) {
  try { return readdirSync(path, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function legacyObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isObject(value) ? value : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function activeLegacyOwner(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    if (code !== "ESRCH") throw error;
    return false;
  }
}

export interface LegacyImport {
  runs: number;
  events: number;
  chats: number;
  skipped: { runs: number; events: number; chats: number };
}

const SAVE_CHAT = `INSERT INTO chats (id, updated_at, record, summary) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, record = excluded.record, summary = excluded.summary`;

function importLegacy(db: DatabaseSync, root: string): LegacyImport {
  const report: LegacyImport = { runs: 0, events: 0, chats: 0, skipped: { runs: 0, events: 0, chats: 0 } };
  const insertRun = db.prepare("INSERT INTO runs (id, created_at, record) VALUES (?, ?, ?)");
  const insertEvent = db.prepare("INSERT INTO run_events (run_id, event) VALUES (?, ?)");
  for (const entry of legacyEntries(root)) {
    const id = entry.name;
    if (!entry.isDirectory() || !RUN_ID.test(id)) continue;
    const text = optionalFile(join(root, id, "run.json"));
    if (text !== undefined) {
      const run = legacyObject(text);
      if (run?.id !== id || typeof run.createdAt !== "string" || !Array.isArray(run.stages) || !isObject(run.totals)) {
        report.skipped.runs++;
      } else {
        if (run.status === "running" && activeLegacyOwner(run.ownerPid)) {
          throw new Error("Wait for active runs in the older Shipyard to finish before importing its history into SQLite.");
        }
        insertRun.run(id, run.createdAt, JSON.stringify(run));
        report.runs++;
      }
    }
    const events = optionalFile(join(root, id, "events.jsonl"));
    for (const line of events?.split("\n") ?? []) {
      if (!line.trim()) continue;
      const event = legacyObject(line);
      if (!event) { report.skipped.events++; continue; }
      insertEvent.run(id, JSON.stringify(event));
      report.events++;
    }
  }

  const chatDir = join(root, ".chat-history");
  const insertChat = db.prepare(SAVE_CHAT);
  for (const entry of legacyEntries(chatDir)) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -5);
    if (!validChatId(id)) continue;
    const text = optionalFile(join(chatDir, entry.name));
    if (text === undefined) continue;
    const record = legacyObject(text);
    if (record?.id !== id || typeof record.title !== "string" || typeof record.updatedAt !== "string" ||
        typeof record.createdAt !== "string" || !isObject(record.context) ||
        !Array.isArray(record.messages) || !record.messages.every(isObject)) {
      report.skipped.chats++;
      continue;
    }
    const chat = { ...record, messageCount: record.messages.length, removed: record.removed ?? [] } as unknown as ChatRecord;
    insertChat.run(id, chat.updatedAt, JSON.stringify(chat), JSON.stringify(chatSummary(chat)));
    report.chats++;
  }
  return report;
}

function transaction<T>(db: DatabaseSync, write: (db: DatabaseSync) => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrate(db: DatabaseSync, root: string): void {
  const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (version() === SCHEMA_VERSION) return;
  transaction(db, () => {
    const previous = version();
    if (previous === SCHEMA_VERSION) return;
    if (previous !== 0) throw new Error(`This Shipyard build cannot open history schema ${previous}.`);
    db.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, record TEXT NOT NULL) STRICT;
      CREATE INDEX runs_by_date ON runs (created_at DESC, id);
      CREATE TABLE run_events (sequence INTEGER PRIMARY KEY, run_id TEXT NOT NULL, event TEXT NOT NULL) STRICT;
      CREATE INDEX events_by_run ON run_events (run_id, sequence DESC);
      CREATE TABLE chats (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, record TEXT NOT NULL, summary TEXT NOT NULL) STRICT;
      CREATE INDEX chats_by_date ON chats (updated_at DESC, id);
      CREATE TABLE history_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `);
    const result = importLegacy(db, root);
    db.prepare("INSERT INTO history_settings (key, value) VALUES ('legacy_import', ?)").run(JSON.stringify(result));
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

export class HistoryDatabase {
  readonly path: string;
  private connection?: DatabaseSync;
  private closed = false;

  constructor(private readonly root: string) {
    this.path = join(root, "shipyard.sqlite3");
  }

  get db(): DatabaseSync {
    if (this.closed) throw new Error("History is closed");
    if (this.connection) return this.connection;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    try { closeSync(openSync(this.path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const db = new sqlite.DatabaseSync(this.path);
    try {
      // Fresh databases use SQLite's default rollback journal. Leave the journal mode alone
      // when opening another connection so it can join an active writer.
      db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}; PRAGMA synchronous = FULL;`);
      db.function("history_fold", { deterministic: true }, (value) => typeof value === "string" ? foldHistorySearch(value) : "");
      migrate(db, this.root);
      this.connection = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  transaction<T>(write: (db: DatabaseSync) => T): T {
    return transaction(this.db, write);
  }

  saveChat(db: DatabaseSync, chat: ChatRecord): ChatSummary {
    const saved = chatSummary(chat);
    db.prepare(SAVE_CHAT).run(chat.id, chat.updatedAt, JSON.stringify(chat), JSON.stringify(saved));
    return saved;
  }

  describe() {
    const db = this.db;
    const count = (table: "runs" | "run_events" | "chats") => Number(db.prepare(`SELECT count(*) AS total FROM ${table}`).get()?.total);
    const value = db.prepare("SELECT value FROM history_settings WHERE key = 'legacy_import'").get()?.value;
    return { path: this.path, runs: count("runs"), events: count("run_events"), chats: count("chats"),
      imported: typeof value === "string" ? JSON.parse(value) as LegacyImport : undefined };
  }

  async backup(): Promise<string> {
    const db = this.db;
    const directory = join(this.root, ".history-backups");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const temporary = join(directory, `.${id}.tmp`);
    const destination = join(directory, `shipyard-${new Date().toISOString().replace(/[:.]/g, "-")}-${id.slice(0, 8)}.sqlite3`);
    closeSync(openSync(temporary, "wx", 0o600));
    try {
      if (typeof sqlite.backup === "function") {
        // Own the connection so a dashboard shutdown cannot close it during a backup.
        const source = new sqlite.DatabaseSync(this.path, { readOnly: true });
        try {
          source.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS};`);
          await sqlite.backup(source, temporary);
        }
        finally { source.close(); }
      } else {
        db.prepare("VACUUM INTO ?").run(temporary);
      }
      const fd = openSync(temporary, "r+");
      try { fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temporary, destination);
      return destination;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  close(): void {
    this.connection?.close();
    this.connection = undefined;
    this.closed = true;
  }
}
