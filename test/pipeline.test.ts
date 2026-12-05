import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { checkExecutable, git } from "../src/exec.ts";
import { runPipeline, makeRunId, commitTitle, type PipelineDeps } from "../src/pipeline.ts";
import { loadRoles } from "../src/roles.ts";
import { RunStore } from "../src/store.ts";
import type { Target } from "../src/config.ts";
import { FakeRunner, makeTargetRepo, tempDir, UNIT_TEST, writeFiles, type Step } from "./helpers.ts";

async function setup(steps: Step[]) {
  const repo = await makeTargetRepo();
  const runner = new FakeRunner(steps);
  const deps: PipelineDeps = {
    config: { model: "test-model", maxGateRetries: 1, worktreeRoot: tempDir("af-wt-") },
    runner,
    store: new RunStore(tempDir("af-runs-")),
    roles: loadRoles(),
  };
  const target: Target = { name: "tiny", path: repo, test: "npm test", e2e: "npm run e2e" };
  return { repo, runner, deps, target };
}

const fixAdd: Step = (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => Number(a) + Number(b);\n" });
const writeUnitTest: Step = (req) => writeFiles(req.cwd, { "test/add.test.js": UNIT_TEST });
const writeE2E = (body: string): Step => (req) =>
  writeFiles(req.cwd, {
    "e2e/add.e2e.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("e2e", () => { ${body} });\n`,
  });

test("a failed gate goes back to the same session, then the run passes and commits per stage", async () => {
  const { runner, deps, target } = await setup([
    writeUnitTest, // backend attempt 1: reproduces the bug, but does not fix it -> gate fails
    fixAdd, // backend attempt 2: fixes it
    writeE2E("assert.equal(add(1, 1), 2);"), // e2e tester
  ]);

  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts instead of adding" }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status, s.attempts.length]), [
    ["implement", "passed", 2],
    ["e2e", "passed", 1],
  ]);
  assert.equal(run.stages[0]!.attempts[0]!.gates[0]!.code !== 0, true, "first gate should fail");

  // Retry resumes the backend's own session, with the gate output in the prompt.
  assert.equal(runner.calls[1]!.resumeSessionId, "session-backend");
  assert.match(runner.calls[1]!.prompt, /gate failed/);
  assert.equal(runner.calls[2]!.role.name, "e2e-tester");
  assert.equal(runner.calls[2]!.lane, "tests");

  const log = await git(["log", "--format=%s", `${run.baseSha}..${run.branch}`], run.repo);
  assert.deepEqual(log.split("\n"), [
    "shipyard(e2e): add() subtracts instead of adding",
    "shipyard(implement): add() subtracts instead of adding",
  ]);
  assert.equal(run.totals.attempts, 3);
  assert.ok(run.totals.costUsd !== null);
  assert.ok(Math.abs(run.totals.costUsd - 0.3) < 1e-9);
  assert.equal(deps.store.get(run.id)?.status, "passed");
});

test("macOS project checks allow a Java HTTP server on IPv4 loopback", { skip: process.platform !== "darwin" }, async (t) => {
  if (spawnSync("java", ["-version"]).status !== 0) return t.skip("Requires a local JDK");
  const worktree = tempDir("af-java-loopback-");
  const source = join(worktree, "Loopback.java");
  try {
    writeFileSync(source, `import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
class Loopback {
  public static void main(String[] args) throws Exception {
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.start();
    System.out.println("Loopback listener started");
    server.stop(0);
  }
}`);
    const result = await checkExecutable("java", [source], worktree, 15_000);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /Loopback listener started/);
  } finally { rmSync(worktree, { recursive: true, force: true }); }
});

test("timing out a macOS check also stops detached test servers", { skip: process.platform !== "darwin" }, async () => {
  const worktree = tempDir("af-detached-check-");
  const script = join(worktree, "start.cjs");
  const server = createServer();
  let childPid: number | undefined;
  try {
    writeFileSync(script, `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', "const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => process.send(s.address().port));"],
  { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
child.once('message', (port) => { console.log(JSON.stringify({ port, pid: child.pid })); child.disconnect(); });
setInterval(() => {}, 1000);
`);
    const result = await checkExecutable(process.execPath, [script], worktree, 2500);
    assert.equal(result.timedOut, true, result.output);
    const { port, pid } = JSON.parse(result.output.trim()) as { port: number; pid: number };
    childPid = pid;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    childPid = undefined;
  } finally {
    server.close();
    if (childPid) try { process.kill(childPid, "SIGKILL"); } catch { /* The check may already have stopped it. */ }
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("a blocked project check preserves test edits without retrying or starting repair", async () => {
  const { runner, deps, target } = await setup([fixAdd, writeE2E("assert.equal(add(1, 1), 2);")]);
  writeFiles(target.path, {
    "package.json": JSON.stringify({ scripts: { test: 'node -e "0"', check: "node blocked-check.cjs" } }),
    "blocked-check.cjs": "console.error('npm error code ENOTCACHED'); process.exitCode = 1;\n",
  });
  const { commitAll } = await import("../src/worktree.ts");
  await commitAll(target.path, "Add the project check");
  target.e2e = "npm run check";

  const run = await runPipeline({ target, kind: "feature", request: "Check addition", crew: ["e2e", "repair"] }, deps);
  assert.equal(run.status, "failed");
  assert.deepEqual(runner.calls.map(({ role }) => role.name), ["backend", "e2e-tester"]);
  const stage = run.stages.at(-1)!;
  assert.equal(stage.name, "e2e");
  assert.equal(stage.attempts.length, 1);
  assert.equal(stage.attempts[0]?.gates.at(-1)?.blocker, "dependencies");
  assert.equal(stage.commit, undefined);
  assert.ok(existsSync(join(run.worktree, "e2e/add.e2e.test.js")));
});

test("the E2E stage runs the existing tests when the tester makes no edits", async () => {
  const { deps, target } = await setup([
    (req) => {
      fixAdd(req);
      writeUnitTest(req);
      writeE2E("assert.equal(add(2, 3), 5);")(req);
    },
    () => ({ summary: "The existing tests exercise the requested behavior." }),
  ]);

  const run = await runPipeline({ target, kind: "feature", request: "Add numbers", crew: ["e2e"] }, deps);
  const e2e = run.stages.at(-1)!;
  assert.equal(run.status, "passed");
  assert.equal(e2e.name, "e2e");
  assert.equal(e2e.attempts[0]?.gates[0]?.code, 0);
  assert.equal(e2e.commit, undefined);
});

test("an E2E failure is sent back to the implementer, and out-of-lane edits by the tester are reverted", async () => {
  const { runner, deps, target } = await setup([
    // backend: correct for numbers only
    (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n", "test/add.test.js": UNIT_TEST }),
    // tester: finds that string input from the API breaks it, and also (wrongly) edits source via the shell
    (req) => {
      writeE2E('assert.equal(add("2", "3"), 5);')(req);
      writeFiles(req.cwd, { "src/add.js": "// tester was here\nexport const add = () => 5;\n" });
    },
    // backend repair, in its original session
    fixAdd,
  ]);

  const run = await runPipeline({ target, kind: "feature", request: "add() must accept numeric strings" }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status]), [
    ["implement", "passed"],
    ["e2e", "failed"],
    ["repair", "passed"],
  ]);
  assert.deepEqual(run.stages[1]!.attempts[0]!.revertedFiles, ["src/add.js"]);

  const repairCall = runner.calls[2]!;
  assert.equal(repairCall.role.name, "backend");
  assert.equal(repairCall.lane, "no-e2e");
  assert.equal(repairCall.resumeSessionId, "session-backend");
  assert.match(repairCall.prompt, /E2E gate fails/);

  // The tester's commit contains only its test, not the reverted source edit.
  const e2eCommit = run.stages[1]!.commit!;
  const files = await git(["show", "--name-only", "--format=", e2eCommit], run.repo);
  assert.equal(files, "e2e/add.e2e.test.js");
});

test("a run stops before a stage it can't pay for, keeping what earlier stages committed", async () => {
  const { runner, deps, target } = await setup([
    (req) => {
      fixAdd(req);
      writeUnitTest(req);
      return { costUsd: 0.45 };
    },
  ]);
  deps.config.maxBudgetUsdPerRun = 10; // the per-run budget below wins over the config's

  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts", budgetUsd: 0.5 }, deps);

  assert.equal(run.status, "failed");
  assert.equal(run.budgetUsd, 0.5);
  assert.match(run.error!, /Stopped before e2e: the run used ~\$0\.45 of its ~\$0\.5 budget/);
  assert.equal(runner.calls.length, 1, "the E2E tester never started");
  assert.equal(runner.calls[0]!.maxBudgetUsd, 0.5, "the agent is capped at what is left of the run budget");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status]), [["implement", "passed"]]);
  assert.ok(run.stages[0]!.commit, "the implement stage's work is kept");
  assert.equal(run.cleanedUp, undefined);
  assert.equal(deps.store.get(run.id)?.status, "failed");
});

test("a retry isn't started once the run budget is spent, and each agent gets only what is left", async () => {
  const { runner, deps, target } = await setup([
    () => ({ costUsd: 0.25, summary: "Goal: make add() add.\nApproach: change the operator.\nFiles: src/add.js\nTasks:\n1. Fix the operator\nTests: add(2, 3) === 5" }), // planner
    (req) => {
      writeUnitTest(req); // gate fails: add() is still broken
      return { costUsd: 0.7 };
    },
  ]);
  deps.config.maxBudgetUsdPerRun = 1;

  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts", crew: ["plan"] }, deps);

  assert.equal(run.status, "failed");
  assert.equal(runner.calls[0]!.maxBudgetUsd, 1);
  assert.ok(Math.abs(runner.calls[1]!.maxBudgetUsd! - 0.75) < 1e-9);
  assert.equal(runner.calls.length, 2, "only ~$0.05 was left, so the retry never ran");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status, s.attempts.length]), [
    ["plan", "passed", 1],
    ["implement", "failed", 1],
  ]);
  assert.match(run.error!, /Stopped before implement: the run used ~\$0\.95 of its ~\$1 budget/);
});

test("without a run budget, agents only have the per-stage cap", async () => {
  const { runner, deps, target } = await setup([fixAdd, writeUnitTest]);
  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts" }, deps);
  assert.equal(run.budgetUsd, undefined);
  assert.equal(runner.calls[0]!.maxBudgetUsd, undefined);
});

test("the run fails after the retry budget, and later stages never start", async () => {
  const { runner, deps, target } = await setup([writeUnitTest, () => {}]);

  const run = await runPipeline({ target, kind: "bug", request: "add() is broken" }, deps);

  assert.equal(run.status, "failed");
  assert.equal(run.stages.length, 1);
  assert.equal(run.stages[0]!.attempts.length, 2); // 1 + maxGateRetries
  assert.equal(runner.calls.length, 2);
  // Nothing was committed on the branch.
  assert.equal(await git(["rev-list", "--count", `${run.baseSha}..${run.branch}`], run.repo), "0");
});

// Regression: a real run with an expired sign-in got a session id and one turn, then the
// existing tests passed on the untouched code and the run was reported as "passed".
test("an agent that cannot run errors the run, never passes it, and leaves no branch behind", async () => {
  const authError = "Failed to authenticate: OAuth session expired and could not be refreshed";
  const { runner, deps, target } = await setup([() => ({ ok: false, sessionId: "s-1", turns: 1, costUsd: 0, error: authError })]);

  const run = await runPipeline({ target, kind: "feature", request: "add a health endpoint" }, deps);

  assert.equal(run.status, "error");
  assert.match(run.error!, /backend agent could not run: Failed to authenticate/);
  assert.equal(runner.calls.length, 1, "no retry and no later stages");
  assert.deepEqual(run.stages[0]!.attempts[0]!.gates, [], "gates must not grade untouched code");
  assert.equal(run.cleanedUp, true);
  assert.equal(existsSync(run.worktree), false);
  assert.equal(await git(["branch", "--list", run.branch], run.repo), "");
});

test("green tests on an unchanged tree do not count: the agent is asked again, then the stage fails", async () => {
  const { runner, deps, target } = await setup([() => {}, () => {}]);

  const run = await runPipeline({ target, kind: "feature", request: "add a health endpoint" }, deps);

  assert.equal(run.status, "failed");
  const attempts = run.stages[0]!.attempts;
  assert.deepEqual(attempts.map((a) => [a.noChanges, a.gates.length, a.passed]), [
    [true, 0, false],
    [true, 0, false],
  ]);
  assert.match(runner.calls[1]!.prompt, /without changing any files/);
});

test("an agent stopped by its turn cap is still graded on the work it did", async () => {
  const { deps, target } = await setup([
    (req) => {
      writeUnitTest(req);
      fixAdd(req);
      return { ok: false, error: "error_max_turns" };
    },
    writeE2E("assert.equal(add(2, 2), 4);"),
  ]);

  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts" }, deps);

  assert.equal(run.status, "passed");
  assert.equal(run.stages[0]!.attempts[0]!.agentOk, false);
  assert.equal(run.stages[0]!.attempts[0]!.passed, true);
});

test("the target repo's own checkout is never touched", async () => {
  const { repo, deps, target } = await setup([writeUnitTest, fixAdd, writeE2E("assert.ok(true);")]);
  await runPipeline({ target, kind: "bug", request: "add() subtracts" }, deps);
  assert.equal(await git(["status", "--porcelain"], repo), "");
  assert.equal(existsSync(join(repo, "test", "add.test.js")), false);
});

test("a run's model and effort reach every agent, and an empty crew leaves only implement", async () => {
  const { runner, deps, target } = await setup([writeUnitTest, fixAdd]);

  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts", model: "claude-haiku-5-5", effort: "low", crew: [] }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => s.name), ["implement"]);
  assert.deepEqual(run.crew, []);
  assert.equal(run.model, "claude-haiku-5-5");
  assert.equal(run.effort, "low");
  assert.deepEqual(runner.calls.map((c) => [c.model, c.effort]), [
    ["claude-haiku-5-5", "low"],
    ["claude-haiku-5-5", "low"],
  ]);
});

test("with repair switched off, an E2E failure fails the run instead of going back to the implementer", async () => {
  const { runner, deps, target } = await setup([
    (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n", "test/add.test.js": UNIT_TEST }),
    writeE2E('assert.equal(add("2", "3"), 5);'),
  ]);

  const run = await runPipeline({ target, kind: "feature", request: "strings", crew: ["e2e"] }, deps);

  assert.equal(run.status, "failed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status]), [
    ["implement", "passed"],
    ["e2e", "failed"],
  ]);
  assert.equal(runner.calls.length, 2, "no repair attempt");
  assert.equal(run.model, "test-model", "without a choice the config default is used");
});

test("commit titles are cut at a word boundary", () => {
  assert.equal(commitTitle("Fix the coupon"), "Fix the coupon");
  const long = "Add DELETE /cart/items/:productId. It removes that product line from the cart and returns its quantity to stock.";
  const title = commitTitle(long);
  assert.equal(title, "Add DELETE /cart/items/:productId. It removes that product…");
  assert.ok(title.length <= 60);
});

test("run ids are sortable and readable", () => {
  const id = makeRunId("Fix the WELCOME10 coupon!! please", new Date("2026-11-20T15:30:12Z"));
  assert.match(id, /^20261120-153012-fix-the-welcome10-coupon-please-[0-9a-f]{4}$/);
});
