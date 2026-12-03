import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { RunStore } from "../src/store.ts";

const exec = promisify(execFile);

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
  const legacy = JSON.stringify({ id, status: "passed", kind: "feature", target: "shop", request: "Organize applications", tags: [],
    createdAt: "2026-01-01T10:00:00.000Z", finishedAt: "2026-01-01T10:05:00.000Z", repo: "repo", branch: "shipyard/legacy", worktree: "worktree",
    baseSha: "abcdef", stages: [], totals: { durationMs: 0, attempts: 0, costUsd: 0, turns: 0, reviewWaitMs: 0 } });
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
  const { ChatHistory } = await import("../src/ui/chat-history.ts");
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
