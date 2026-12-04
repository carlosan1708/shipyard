import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { RunStore, type RunRecord } from "../src/store.ts";
import { ChatHistory } from "../src/ui/chat-history.ts";

const exec = promisify(execFile);

function legacyRun(id: string): Omit<RunRecord, "provider"> {
  return { id, status: "passed", kind: "feature", target: "shop", request: "Organize applications", tags: [],
    createdAt: "2026-01-01T10:00:00.000Z", finishedAt: "2026-01-01T10:05:00.000Z", repo: "repo", branch: `shipyard/${id}`, worktree: "worktree",
    baseSha: "abcdef", stages: [], totals: { durationMs: 0, attempts: 0, costUsd: 0, turns: 0, reviewWaitMs: 0 } };
}

test("older run history imports once and later changes survive independently of the legacy files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-history-"));
  const id = "legacy-run";
  const store = new RunStore(directory);
  const reopened = new RunStore(directory);
  t.after(() => {
    store.close();
    reopened.close();
    rmSync(directory, { force: true, recursive: true });
  });
  const dir = store.dir(id);
  mkdirSync(dir);
  const legacy = JSON.stringify(legacyRun(id));
  const record = join(dir, "run.json");
  writeFileSync(record, legacy);
  writeFileSync(join(dir, "events.jsonl"), '{"type":"first"}\ninvalid\n{"type":"second"}\n');

  const [run] = store.list();
  assert.equal(run?.provider, "claude");
  assert.ok(run);
  store.save({ ...run, archivedAt: "2026-01-01T11:00:00.000Z" });
  store.event(id, { type: "third" });
  store.close();

  assert.equal(readFileSync(record, "utf8"), legacy);
  assert.equal(reopened.get(id)?.archivedAt, "2026-01-01T11:00:00.000Z");
  assert.deepEqual(reopened.events(id, 2).map(({ type }) => type), ["second", "third"]);
  assert.deepEqual(reopened.events(id, 0), []);
  assert.deepEqual(reopened.events(id, Infinity).map(({ type }) => type), ["first", "second", "third"]);
  assert.equal(reopened.history.describe().imported?.skipped.events, 1);
});

test("legacy import waits for an active writer and can retry without duplicating events", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-history-retry-"));
  const store = new RunStore(directory);
  t.after(() => { store.close(); rmSync(directory, { force: true, recursive: true }); });
  const first = "a-finished-run";
  const second = "z-running-run";
  for (const id of [first, second]) mkdirSync(store.dir(id));
  const firstFile = join(store.dir(first), "run.json");
  const secondFile = join(store.dir(second), "run.json");
  const finished = JSON.stringify(legacyRun(first));
  writeFileSync(firstFile, finished);
  writeFileSync(join(store.dir(first), "events.jsonl"), '{"type":"first"}\n');
  writeFileSync(secondFile, JSON.stringify({ ...legacyRun(second), status: "running", ownerPid: process.pid }));

  assert.throws(() => store.list(), /Wait for active runs in the older Shipyard/);
  writeFileSync(secondFile, JSON.stringify(legacyRun(second)));
  assert.deepEqual(store.list().map(({ id }) => id), [first, second]);
  assert.deepEqual(store.events(first), [{ type: "first" }]);
  assert.equal(readFileSync(firstFile, "utf8"), finished);
  assert.deepEqual(store.history.describe().imported, { runs: 2, events: 1, chats: 0, skipped: { runs: 0, events: 0, chats: 0 } });
});

test("a closed history cannot reopen its SQLite connection when a late request reads it", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-history-closed-"));
  const store = new RunStore(directory);
  t.after(() => { store.close(); rmSync(directory, { force: true, recursive: true }); });
  store.event("saved-run", { type: "before_shutdown" });
  store.close();

  assert.throws(() => store.list(), /History is closed/);
  assert.throws(() => store.event("saved-run", { type: "after_shutdown" }), /History is closed/);

  const reopened = new RunStore(directory);
  try { assert.deepEqual(reopened.events("saved-run").map(({ type }) => type), ["before_shutdown"]); }
  finally { reopened.close(); }
});

test("a SQLite backup can restore run state, sequenced events, and its linked chat together", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-history-restore-"));
  const store = new RunStore(join(directory, "source"));
  const restored = new RunStore(join(directory, "restore"));
  t.after(() => { store.close(); restored.close(); rmSync(directory, { force: true, recursive: true }); });
  const id = "checked-run";
  const archivedAt = "2026-01-01T11:00:00.000Z";
  const chatId = randomUUID();
  const chats = new ChatHistory(store.history);
  store.save({ ...legacyRun(id), provider: "codex", archivedAt, completionRead: true });
  store.event(id, { type: "gate_start", runner: "docker" });
  store.event(id, { type: "gate_end", runner: "docker", code: 0 });
  const message = { id: randomUUID(), role: "user", runId: id, content: "Review the completed Docker check" };
  chats.save(chatId, { context: { runId: id, target: "shop", provider: "codex" }, messages: [message] });

  const snapshot = await store.history.backup();
  assert.equal(store.delete(id), true);
  mkdirSync(join(directory, "restore"));
  copyFileSync(snapshot, restored.history.path);

  assert.equal(store.get(id), null);
  const restoredRun = restored.get(id);
  assert.equal(restoredRun?.archivedAt, archivedAt);
  assert.equal(restoredRun?.completionRead, true);
  assert.equal(restoredRun?.provider, "codex");
  assert.deepEqual(restored.events(id).map(({ type }) => type), ["gate_start", "gate_end"]);
  const restoredChat = new ChatHistory(restored.history).get(chatId);
  assert.equal(restoredChat?.context.runId, id);
  assert.deepEqual(restoredChat?.messages, [message]);
});

test("separate processes can initialize history and save events and messages without losing either", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-shared-history-"));
  const store = new RunStore(directory);
  t.after(() => { store.close(); rmSync(directory, { force: true, recursive: true }); });
  const chatId = randomUUID();
  const script = (writer: string) => `
    import { RunStore } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    import { ChatHistory } from ${JSON.stringify(new URL("../src/ui/chat-history.ts", import.meta.url).href)};
    const store = new RunStore(${JSON.stringify(directory)});
    const chat = new ChatHistory(store.history);
    chat.save(${JSON.stringify(chatId)}, { messages: [{ id: ${JSON.stringify(randomUUID())}, role: "user", content: ${JSON.stringify(writer)} }] });
    for (let index = 0; index < 40; index++) store.event("run", { writer: ${JSON.stringify(writer)}, index });
    store.close();
  `;
  await Promise.all(["first", "second"].map((writer) => exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script(writer)])));
  const events = store.events("run", Infinity);
  assert.equal(events.length, 80);
  for (const writer of ["first", "second"]) {
    assert.equal(events.filter((event) => event.writer === writer).length, 40);
  }
  assert.deepEqual(new ChatHistory(store.history).get(chatId)?.messages.map(({ content }) => content).sort(), ["first", "second"]);
});

test("branch claims work without symlink permissions and only their owner releases them", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-branch-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const run = { repo: directory, branch: "shipyard/sample" };
  const store = new RunStore(directory);
  const otherStore = new RunStore(directory);
  const release = store.claimBranch(run);
  assert.ok(release);
  assert.equal(otherStore.claimBranch(run), undefined);
  const releaseOtherBranch = otherStore.claimBranch({ ...run, branch: "shipyard/other" });
  assert.ok(releaseOtherBranch);
  releaseOtherBranch();
  release();

  const releaseNext = otherStore.claimBranch(run);
  assert.ok(releaseNext);
  release();
  assert.equal(store.claimBranch(run), undefined);
  releaseNext();
  assert.deepEqual(readdirSync(join(directory, ".branch-locks")), []);
});

test("a branch claim is recoverable after its owner exits", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shipyard-branch-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const run = { repo: directory, branch: "shipyard/sample" };
  const script = `
    import { RunStore } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const release = new RunStore(${JSON.stringify(directory)}).claimBranch(${JSON.stringify(run)});
    if (!release) process.exit(1);
  `;
  await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script]);
  assert.equal(readdirSync(join(directory, ".branch-locks")).length, 1);
  const release = new RunStore(directory).claimBranch(run);
  assert.ok(release);
  release();
  assert.deepEqual(readdirSync(join(directory, ".branch-locks")), []);
});
