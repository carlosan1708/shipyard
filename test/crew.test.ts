import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, loadTasks, makeSandbox, runHidden } from "../src/eval.ts";
import { git } from "../src/exec.ts";
import { checkToolUse, inLane } from "../src/guards.ts";
import { runPipeline, type PipelineDeps } from "../src/pipeline.ts";
import { loadRoles } from "../src/roles.ts";
import { RunControl } from "../src/run-control.ts";
import { RunStore, type RunRecord } from "../src/store.ts";
import { createWorktree, repoRoot } from "../src/worktree.ts";
import type { Target } from "../src/config.ts";
import { FakeRunner, makeTargetRepo, tempDir, UNIT_TEST, writeFiles, type Step } from "./helpers.ts";

async function setup(steps: Step[], target?: Partial<Target>) {
  const repo = await makeTargetRepo();
  const runner = new FakeRunner(steps);
  const deps: PipelineDeps = {
    config: { model: "m", maxGateRetries: 1, worktreeRoot: tempDir("sy-wt-") },
    runner,
    store: new RunStore(tempDir("sy-runs-")),
    roles: loadRoles(),
  };
  return { runner, deps, target: { name: "tiny", path: repo, test: "npm test", e2e: "npm run e2e", ...target } as Target };
}

const PLAN = "Goal: make add() add.\nApproach: change the operator.\nFiles: src/add.js\nTasks:\n1. Write a failing test\n2. Fix the operator\nTests: add(2, 3) === 5";
const fix: Step = (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => Number(a) + Number(b);\n", "test/add.test.js": UNIT_TEST });
const e2e: Step = (req) =>
  writeFiles(req.cwd, { "e2e/add.e2e.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("e2e", () => assert.equal(add(2, 2), 4));\n' });
const approve = { verdict: "approve", summary: "Small, correct change.", findings: [{ severity: "nit", file: "src/add.js", line: 1, issue: "Number() twice reads a bit noisy." }] };

test("focused Playwright keeps the unit gate and persists exact browser file filters", async () => {
  const selected = "e2e/smoke.e2e.test.js";
  const { deps, target } = await setup([fix, (req) => {
    assert.ok(req.prompt.includes(`selected specs so the gate executes them: ${selected}.`));
  }], {
    e2e: "node -e \"process.exit(17)\"",
    focusedPlaywright: { directory: "e2e", command: `node -e "if (!new RegExp(process.argv[1]).test('/app/${selected}')) process.exit(19)" --` },
  });
  const run = await runPipeline({ target, kind: "feature", request: "Fix addition", crew: ["e2e"], playwrightSpecs: [selected] }, deps);
  assert.equal(run.status, "passed", run.error ?? "The focused run did not pass");
  assert.deepEqual(deps.store.get(run.id)?.playwrightSpecs, [selected]);
  assert.equal(run.stages[0]?.attempts[0]?.gates[0]?.command, "npm test");
  assert.ok(run.stages.at(-1)?.attempts[0]?.gates[0]?.command.startsWith(target.focusedPlaywright!.command));
});

test("parallel reviews overlap in isolated snapshots for both providers", { timeout: 12_000 }, async () => {
  for (const provider of ["claude", "codex"] as const) {
    const entered = new Set<string>();
    let releaseReviews!: () => void;
    const together = new Promise<void>((resolve) => { releaseReviews = resolve; });
    let reviewHead = "";
    const enteredReview: Step = async (req) => {
      entered.add(req.cwd);
      if (entered.size === 2) releaseReviews();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([together, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Reviews did not overlap")), 2_000); })]);
      } finally { clearTimeout(timer); }
      assert.equal(await git(["rev-parse", "HEAD"], req.cwd), reviewHead);
      assert.equal(req.lane, "none");
      if (provider === "claude") assert.ok(Math.abs(req.maxBudgetUsd! - 0.35) < 1e-9);
      if (req.role.name === "reviewer") {
        writeFiles(req.cwd, { "scratch.txt": "This file stays in its review snapshot." });
        return { structured: approve };
      }
      assert.equal(req.role.name, "security-auditor");
      assert.equal(existsSync(join(req.cwd, "scratch.txt")), false);
      return { structured: { verdict: "pass", summary: "No findings.", findings: [] } };
    };
    const { deps, target, runner } = await setup([enteredReview, enteredReview]);
    const repo = await repoRoot(target.path);
    const worktree = join(deps.config.worktreeRoot, "main");
    const branch = "shipyard/parallel-test";
    reviewHead = await createWorktree(repo, worktree, branch);
    deps.control = new RunControl();
    const saved: RunRecord = { id: "parallel-test", target: target.name, request: "Review the implementation", kind: "feature", status: "stopped", tags: [],
      createdAt: new Date().toISOString(), repo, branch, worktree, baseSha: reviewHead, provider, budgetUsd: provider === "claude" ? 0.8 : undefined,
      crew: ["review", "security"], parallelReviews: true,
      stages: [{ name: "implement", role: "backend", status: "passed", commit: reviewHead, finalized: true,
        attempts: [{ attempt: 1, agentOk: true, provider, costUsd: provider === "claude" ? 0.1 : null, turns: 1, durationMs: 1, summary: "Implemented.", gates: [], passed: true }] }],
      totals: { costUsd: 0.1, turns: 1, attempts: 1, durationMs: 1, reviewWaitMs: 0 },
    };
    const run = await runPipeline({ target, kind: "feature", request: saved.request, crew: ["review", "security"], resume: saved }, deps);
    assert.equal(run.status, "passed", run.error ?? "The reviews did not finish successfully");
    assert.deepEqual(run.stages.filter((stage) => stage.parallel).map(({ name }) => name), ["review", "security"]);
    assert.equal(runner.calls.length, 2);
    assert.ok([...entered].every((path) => path !== worktree && !existsSync(path)));
    assert.equal(existsSync(join(worktree, "scratch.txt")), false);
    assert.deepEqual(run.stages[1]?.attempts[0]?.revertedFiles, ["scratch.txt"]);
  }
});

test("either provider can prepare a Google Cloud release without committing changes", async () => {
  for (const provider of ["claude", "codex"] as const) {
    const { deps, target, runner } = await setup([fix, () => ({ summary: "An image and an authorized target are needed." })]);
    const run = await runPipeline({ target, provider, kind: "feature", request: "Add support for numeric strings", crew: ["cloud-release"] }, deps);
    assert.equal(run.status, "passed");
    const stage = run.stages.at(-1)!;
    assert.equal(stage.name, "cloud-release");
    assert.equal(stage.role, "google-cloud-releaser");
    assert.equal(stage.commit, undefined);
    assert.equal(runner.calls.at(-1)?.lane, "none");
    assert.equal(stage.attempts[0]?.provider, provider);
  }
});

test("the full crew: plan, implement, review, e2e, docs and release, each committed where it changes something", async () => {
  const { runner, deps, target } = await setup([
    (req) => {
      writeFiles(req.cwd, { "stray.txt": "a planner should not write files\n" }); // via the shell, say
      return { summary: PLAN };
    },
    fix,
    () => ({ structured: approve, summary: "" }),
    e2e,
    (req) => {
      assert.equal(req.role.name, "reviewer");
      assert.equal(req.resumeSessionId, undefined);
      assert.ok(existsSync(join(req.cwd, "e2e/add.e2e.test.js")));
      return { structured: approve };
    },
    (req) => writeFiles(req.cwd, { "README.md": "# tiny\n\n`add(a, b)` adds numbers, also numeric strings.\n" }),
    (req) => {
      const pkg = JSON.parse(readFileSync(join(req.cwd, "package.json"), "utf8"));
      writeFiles(req.cwd, { "package.json": JSON.stringify({ ...pkg, version: "0.2.0" }), "CHANGELOG.md": "## 0.2.0\n- add() adds\n" });
      return { summary: "Release notes: add() now adds." };
    },
  ]);

  const run = await runPipeline({ target, kind: "bug", request: "add() subtracts", crew: ["plan", "review", "e2e", "repair", "docs", "release"] }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.role, s.status]), [
    ["plan", "planner", "passed"],
    ["implement", "backend", "passed"],
    ["review", "reviewer", "passed"],
    ["e2e", "e2e-tester", "passed"],
    ["review-recheck", "reviewer", "passed"],
    ["docs", "docs-writer", "passed"],
    ["release", "release-manager", "passed"],
  ]);
  // The plan reaches the implementer, the reviewer and nothing is lost on the way.
  assert.match(runner.calls[1]!.prompt, /<plan>\nGoal: make add\(\) add\./);
  assert.match(runner.calls[2]!.prompt, /git diff [0-9a-f]{12}\.\.HEAD/);
  assert.equal(runner.calls[2]!.resumeSessionId, undefined, "the reviewer starts fresh");
  assert.ok(runner.calls[2]!.outputSchema, "the reviewer is asked for a structured verdict");
  // The planner is read-only: its stray file is gone and was never committed.
  assert.deepEqual(run.stages[0]!.attempts[0]!.revertedFiles, ["stray.txt"]);
  assert.equal(existsSync(join(run.worktree, "stray.txt")), false);
  // The review verdict is kept as data and shown as text.
  assert.deepEqual((run.stages[2]!.attempts[0]!.output as { verdict: string }).verdict, "approve");
  assert.match(run.stages[2]!.attempts[0]!.summary, /\[nit\] src\/add\.js:1: Number\(\) twice/);
  // Only stages that changed something have a commit.
  const log = await git(["log", "--format=%s", `${run.baseSha}..${run.branch}`], run.repo);
  assert.deepEqual(log.split("\n").map((s) => s.split(":")[0]), ["shipyard(release)", "shipyard(docs)", "shipyard(e2e)", "shipyard(implement)"]);
  assert.equal(JSON.parse(await git(["show", `${run.branch}:package.json`], run.repo)).version, "0.2.0");
});

test("a review that requests changes sends the findings back to the implementer's own session", async () => {
  const { runner, deps, target } = await setup([
    (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n", "test/add.test.js": UNIT_TEST }),
    () => ({
      structured: {
        verdict: "request_changes",
        summary: "Works for numbers only.",
        findings: [{ severity: "major", file: "src/add.js", line: 1, issue: "Numeric strings from the API get concatenated.", suggestion: "Coerce with Number()." }],
      },
    }),
    fix,
    () => ({ structured: approve }),
  ]);

  const run = await runPipeline({ target, kind: "feature", request: "add() handles API input", crew: ["review"] }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status]), [
    ["implement", "passed"],
    ["review", "failed"],
    ["revise", "passed"],
    ["review-recheck", "passed"],
  ]);
  const revise = runner.calls[2]!;
  assert.equal(revise.role.name, "backend");
  assert.equal(revise.resumeSessionId, "session-backend");
  assert.match(revise.prompt, /\[major\] src\/add\.js:1: Numeric strings from the API get concatenated\.\n {2}→ Coerce with Number\(\)\./);
  const recheck = runner.calls[3]!;
  assert.equal(recheck.role.name, "reviewer");
  assert.equal(recheck.resumeSessionId, undefined);
  assert.match(recheck.prompt, /<previous-findings>[\s\S]*Numeric strings from the API get concatenated/);
  assert.match(await git(["log", "-1", "--format=%s", run.branch], run.repo), /^shipyard\(revise\)/);
});

test("a missing application index stays blocked until an independent reviewer verifies the correction", async (t) => {
  const task = loadTasks().find(({ id }) => id === "bug-missing-application-index");
  assert.ok(task?.seed);
  const indexPath = "firestore.indexes.json";
  const missingIndex = "The Applied page query requires a composite Firestore index.";
  const reviewIndex = async (req: Parameters<Step>[0]) => {
    assert.equal(req.role.name, "reviewer");
    assert.equal(req.resumeSessionId, undefined);
    assert.match(req.role.prompt, /required indexes/);
    assert.match(req.role.prompt, /replace the backend or call that could fail/);
    const result = await runHidden(task, req.cwd);
    return { structured: result.code === 0 ? approve : {
      verdict: "request_changes", summary: missingIndex,
      findings: [{ severity: "blocker", file: indexPath, line: 2, issue: missingIndex }],
    } };
  };

  for (const provider of ["claude", "codex"] as const) {
    for (const corrected of [false, true]) {
      await t.test(`${provider}: ${corrected ? "index restored" : "index still missing"}`, async () => {
        const repo = await makeSandbox(task, []);
        const manifest = readFileSync(join(repo, indexPath), "utf8");
        const { deps, runner, target } = await setup([
          (req) => applyEdits(req.cwd, task.seed!),
          reviewIndex,
          (req) => {
            if (corrected) writeFiles(req.cwd, { [indexPath]: manifest });
            return { summary: "Reviewed the index requirements." };
          },
          async (req) => {
            assert.match(req.prompt, /<previous-findings>[\s\S]*requires a composite Firestore index/);
            assert.match(req.prompt, /<correction-summary>\nReviewed the index requirements/);
            return reviewIndex(req);
          },
          () => ({ summary: "Release notes ready." }),
        ], { path: repo });

        const run = await runPipeline({ target, kind: "feature", request: task.request, provider, crew: ["review", "release"] }, deps);
        assert.equal(run.status, corrected ? "passed" : "failed", run.error ?? "unexpected final run status");
        const revision = run.stages.find(({ name }) => name === "revise");
        assert.equal(revision?.attempts.at(-1)?.gates[0]?.code, 0, "the normal check passes even without the index");
        assert.equal(run.stages.find(({ name }) => name === "review-recheck")?.status, corrected ? "passed" : "failed");
        assert.equal(run.stages.some(({ name }) => name === "release"), corrected);
        assert.equal(runner.calls.length, corrected ? 5 : 4);
        if (!corrected) assert.match(run.error ?? "", /requires a composite Firestore index/);
      });
    }
  }
});

test("the UI/UX stage polishes the implemented work before review and preserves E2E tests", async () => {
  const { runner, deps, target } = await setup([
    fix,
    (req) => {
      assert.equal(req.role.name, "ui-ux");
      assert.equal(req.resumeSessionId, undefined);
      assert.match(req.prompt, /Polish the interface/);
      assert.match(readFileSync(join(req.cwd, "src/add.js"), "utf8"), /Number\(a\)/);
      writeFiles(req.cwd, { "styles.css": "body { color: navy; }\n", "e2e/stray.e2e.test.js": "// outside the lane" });
    },
    () => ({ structured: approve }),
  ]);
  const run = await runPipeline({ target, kind: "feature", request: "Polish the interface", crew: ["design", "review"] }, deps);
  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((stage) => stage.name), ["implement", "design", "review"]);
  assert.equal(run.stages[1]!.attempts[0]!.gates[0]!.code, 0);
  assert.deepEqual(run.stages[1]!.attempts[0]!.revertedFiles, ["e2e/stray.e2e.test.js"]);
  assert.ok(run.stages[1]!.commit);
  assert.equal(runner.calls.length, 3);
});

test("resuming a revision replays its assignments without re-running the orchestrator or completed specialists", async () => {
  const control = new RunControl();
  const { deps, target } = await setup([
    () => ({ structured: { assignments: [
      { role: "backend", task: "Fix addition" },
      { role: "ui-ux", task: "Improve the colors" },
    ] } }),
    fix,
    () => { control.stop(); },
  ], { e2e: undefined });
  const baseSha = await git(["rev-parse", "HEAD"], target.path);
  const req = {
    target, kind: "feature" as const, request: "Fix and restyle", crew: [],
    followUp: { runId: "source", brief: "Make a tiny app", baseSha, orchestrated: true as const },
  };
  const stopped = await runPipeline(req, { ...deps, control });
  assert.equal(stopped.status, "stopped");
  const backendCommit = stopped.stages[1]?.commit;
  assert.ok(backendCommit);
  const runner = new FakeRunner([(req) => {
    assert.equal(req.role.name, "ui-ux");
    assert.match(req.prompt, /Improve the colors/);
    writeFiles(req.cwd, { "styles.css": "body { color: navy; }\n" });
  }]);
  const revised = await runPipeline({ ...req, resume: stopped }, { ...deps, runner });
  assert.equal(revised.status, "passed");
  assert.equal(revised.stages[1]?.commit, backendCommit);
  assert.equal(runner.calls.length, 1);
  assert.ok(revised.stages[2]?.commit);
});

test("reviewed revisions run end-to-end checks once, only after review approves", async (t) => {
  for (const approved of [false, true]) await t.test(approved ? "approved" : "blocked", async () => {
    const marker = join(tempDir("sy-revision-check-"), "runs");
    const command = `node -e 'require("node:fs").appendFileSync(${JSON.stringify(marker)}, "checked\\n")'`;
    const { deps, target, runner } = await setup([
      () => ({ structured: { assignments: [
        { role: "backend", task: "Fix addition" },
        { role: "ui-ux", task: "Improve the colors" },
      ] } }),
      fix,
      (req) => writeFiles(req.cwd, { "styles.css": "body { color: navy; }\n" }),
      (req) => {
        assert.equal(req.role.name, "reviewer");
        assert.equal(existsSync(marker), false, "the expensive check ran before the reviewer");
        assert.match(readFileSync(join(req.cwd, "styles.css"), "utf8"), /navy/);
        return { structured: approved ? approve : {
          verdict: "request_changes", summary: "Color contrast needs a fix.",
          findings: [{ severity: "major", file: "styles.css", line: 1, issue: "Fix the color contrast." }],
        } };
      },
    ], { e2e: command });
    const baseSha = await git(["rev-parse", "HEAD"], target.path);
    const run = await runPipeline({ target, kind: "feature", request: "Fix and restyle", crew: [],
      followUp: { runId: "source", brief: "Make a tiny app", baseSha, orchestrated: true, review: { baseSha } },
    }, deps);
    assert.equal(run.status, approved ? "passed" : "failed", run.error ?? "Unexpected revision status");
    assert.equal(runner.calls.length, 4);
    if (approved) {
      assert.equal(readFileSync(marker, "utf8"), "checked\n");
      assert.equal(run.stages.at(-1)?.attempts[0]?.gates[0]?.command, command);
    } else {
      assert.equal(existsSync(marker), false);
      assert.match(run.error ?? "", /Fix the color contrast/);
    }
  });
});

test("a reviewed Codex revision repairs a failed end-to-end check and reviews the repair", async () => {
  const command = `node -e 'process.exit(require("node:fs").existsSync("e2e/repaired.txt") ? 0 : 1)'`;
  const { deps, target, runner } = await setup([
    () => ({ structured: { assignments: [{ role: "backend", task: "Fix addition" }] } }),
    fix,
    (req) => {
      assert.equal(existsSync(join(req.cwd, "e2e/repaired.txt")), false);
      return { structured: approve };
    },
    (req) => {
      assert.match(req.prompt, /exit code 1/);
      writeFiles(req.cwd, { "e2e/repaired.txt": "The application now passes the deployment check.\n" });
    },
    (req) => {
      assert.equal(req.role.name, "reviewer");
      assert.equal(existsSync(join(req.cwd, "e2e/repaired.txt")), true);
      return { structured: approve };
    },
  ], { e2e: command });
  const baseSha = await git(["rev-parse", "HEAD"], target.path);
  const run = await runPipeline({ target, kind: "feature", request: "Fix addition", provider: "codex", crew: [],
    followUp: { runId: "source", brief: "Make a tiny app", baseSha, orchestrated: true, review: { baseSha } },
  }, deps);
  assert.equal(run.status, "passed", run.error ?? "Revision failed");
  assert.deepEqual(run.stages.slice(-4).map(({ name, status }) => [name, status]), [
    ["review-recheck", "passed"], ["revision-checks", "failed"], ["repair", "passed"], ["revision-repair-review", "passed"],
  ]);
  assert.equal(runner.calls.length, 5);
});

test("the implementer may disagree with a finding: no change, an explanation, and the tests still gate it", async () => {
  const { deps, target } = await setup([
    fix,
    () => ({ structured: { verdict: "request_changes", summary: "x", findings: [{ severity: "major", issue: "Rename add() to sum()." }] } }),
    () => ({ summary: "I kept add(): it's the public API name used by callers; renaming would break them." }),
    (req) => {
      assert.match(req.prompt, /<correction-summary>\nI kept add\(\)/);
      return { structured: approve };
    },
  ]);
  const run = await runPipeline({ target, kind: "feature", request: "x", crew: ["review"] }, deps);
  assert.equal(run.status, "passed");
  const revise = run.stages[2]!;
  assert.equal(revise.status, "passed");
  assert.equal(revise.commit, undefined);
  assert.match(revise.attempts[0]!.summary, /kept add\(\)/);
  assert.equal(revise.attempts[0]!.gates[0]!.code, 0, "the tests still ran");
});

test("minor findings alone don't send the change back", async () => {
  const { runner, deps, target } = await setup([fix, () => ({ structured: approve })]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["review"] }, deps);
  assert.equal(run.status, "passed");
  assert.equal(runner.calls.length, 2);
});

test("a reviewer without a verdict fails the run instead of guessing", async () => {
  const { deps, target } = await setup([fix, () => ({ summary: "I think it's fine?" })]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["review"] }, deps);
  assert.equal(run.status, "failed");
  assert.equal(run.stages.at(-1)!.name, "review");
});

test("a planner that doesn't produce a plan is asked again", async () => {
  const { runner, deps, target } = await setup([() => ({ summary: "Looked around." }), () => ({ summary: PLAN }), fix]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["plan"] }, deps);
  assert.equal(run.status, "passed");
  assert.equal(run.stages[0]!.attempts.length, 2);
  assert.match(runner.calls[1]!.prompt, /didn't contain a plan/);
});

test("docs may change nothing, but may only change docs", async () => {
  const { deps, target } = await setup([
    fix,
    (req) => {
      writeFiles(req.cwd, { "src/add.js": "// docs writer was here\n", "docs/usage.md": "# Usage\n" });
      return { summary: "Documented usage." };
    },
  ]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["docs"] }, deps);
  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages[1]!.attempts[0]!.revertedFiles, ["src/add.js"]);
  assert.equal(await git(["show", "--name-only", "--format=", run.stages[1]!.commit!], run.repo), "docs/usage.md");

  const quiet = await setup([fix, () => ({ summary: "Nothing user-facing changed." })]);
  const run2 = await runPipeline({ target: quiet.target, kind: "bug", request: "x", crew: ["docs"] }, quiet.deps);
  assert.equal(run2.status, "passed");
  assert.equal(run2.stages[1]!.commit, undefined);
});

test("the frontend implementer repairs the E2E failure and the reviewer checks the new code", async () => {
  const { runner, deps, target } = await setup([
    (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n", "test/add.test.js": UNIT_TEST }),
    () => ({ structured: approve }),
    (req) => writeFiles(req.cwd, { "e2e/add.e2e.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("e2e", () => assert.equal(add("2", "3"), 5));\n' }),
    fix,
    (req) => {
      assert.match(readFileSync(join(req.cwd, "src/add.js"), "utf8"), /Number\(a\)/);
      assert.equal(req.resumeSessionId, undefined);
      return { structured: approve };
    },
  ]);
  const run = await runPipeline({ target, kind: "feature", request: "x", implementer: "frontend", crew: ["review", "e2e", "repair"] }, deps);
  assert.equal(run.status, "passed");
  assert.equal(run.implementer, "frontend");
  assert.deepEqual(runner.calls.map((c) => c.role.name), ["frontend", "reviewer", "e2e-tester", "frontend", "reviewer"]);
  assert.equal(runner.calls[3]!.resumeSessionId, "session-frontend");
  assert.equal(run.stages.at(-1)?.name, "review-recheck");
});

test("a runner that throws closes the stage as failed instead of leaving it running", async () => {
  const { deps, target } = await setup([
    fix,
    () => {
      throw new Error("ENOENT: no such file or directory");
    },
  ]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["docs"] }, deps);
  assert.equal(run.status, "error");
  assert.match(run.error!, /docs-writer agent could not run: ENOENT/);
  assert.deepEqual(run.stages.map((s) => [s.name, s.status]), [
    ["implement", "passed"],
    ["docs", "failed"],
  ]);
});

// ── bug-triager ──────────────────────────────────────────

const reproTest = (req: Parameters<Step>[0]) =>
  writeFiles(req.cwd, { "test/repro.test.js": 'import { describe, test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ndescribe("addition", () => {\n  test("add(2, 3) is 5", () => assert.equal(add(2, 3), 5, "addition returns the sum"));\n});\n' });
const triageReport = (reproduced = true) => ({
  structured: {
    reproduced,
    reproduction_test: "test/repro.test.js",
    test_name: "add(2, 3) is 5",
    assertion_message: "addition returns the sum",
    steps: "call add(2, 3)",
    expected: "5",
    actual: "-1",
    suspected_cause: "subtraction instead of addition",
    suspected_files: ["src/add.js"],
  },
});

test("triage proves the bug with a failing test first; the implementer must make it pass", async () => {
  const { runner, deps, target } = await setup([
    (req) => {
      reproTest(req);
      return triageReport();
    },
    (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n" }),
  ]);

  const run = await runPipeline({ target, kind: "bug", request: "the calculator is wrong", crew: ["triage"] }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.role, s.status]), [
    ["triage", "bug-triager", "passed"],
    ["implement", "backend", "passed"],
  ]);
  const gate = run.stages[0]!.attempts[0]!.gates[0]!;
  assert.equal(gate.expectFailure, true);
  assert.notEqual(gate.code, 0, "the tests failed on the current code: the bug is real");
  // The reproduction is committed on its own, and the implementer is told to make it pass.
  assert.equal(await git(["show", "--name-only", "--format=", run.stages[0]!.commit!], run.repo), "test/repro.test.js");
  assert.match(runner.calls[1]!.prompt, /reproduced this bug with a failing test in test\/repro\.test\.js/);
  assert.match(runner.calls[1]!.prompt, /<triage>\nReproduced by test\/repro\.test\.js\./);
  assert.equal(runner.calls[0]!.lane, "tests", "the triager may only write tests");
});

test("the approved reproduction records the same named test on both commits for either provider", async () => {
  for (const provider of ["claude", "codex"] as const) {
    const { deps, target } = await setup([
      (req) => { reproTest(req); return triageReport(); },
      (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n" }),
    ]);
    deps.checkpoints = { stages: ["triage"], review: async (ctx) => {
      assert.equal(ctx.expectedBehavior, "5");
      return { action: "continue" };
    } };
    const run = await runPipeline({ target, kind: "bug", provider, request: "add subtracts", crew: ["triage"] }, deps);
    assert.equal(run.status, "passed", run.error ?? "");
    assert.equal(run.bugVerification?.head, run.stages.at(-1)?.commit);
    assert.equal(run.bugVerification?.before?.outcome, "expected-failure", run.bugVerification?.gap ?? "");
    assert.equal(run.bugVerification?.after?.outcome, "passed", run.bugVerification?.gap ?? "");
    assert.equal(run.bugVerification?.gap, undefined);
  }
});

test("a weakened final test cannot verify the bug even when all project gates pass", async () => {
  const { deps, target } = await setup([
    (req) => { reproTest(req); return triageReport(); },
    (req) => {
      reproTest(req);
      const path = "test/repro.test.js";
      const test = readFileSync(join(req.cwd, path), "utf8").replace('assert.equal(add(2, 3), 5,', 'assert.equal(5, 5,');
      writeFiles(req.cwd, { [path]: test, "src/add.js": "export const add = (a, b) => a + b;\n" });
    },
  ]);
  deps.checkpoints = { stages: ["triage"], review: async () => ({ action: "continue" }) };
  const run = await runPipeline({ target, kind: "bug", request: "add subtracts", crew: ["triage"] }, deps);
  assert.equal(run.status, "passed", run.error ?? "");
  assert.equal(run.bugVerification?.before?.outcome, "inconclusive");
  assert.equal(run.bugVerification?.after?.outcome, "passed");
  assert.match(run.bugVerification?.gap ?? "", /did not reproduce/);
});

test("a triage test that passes on the current code doesn't count as a reproduction", async () => {
  const { runner, deps, target } = await setup([
    (req) => {
      writeFiles(req.cwd, { "test/repro.test.js": 'import { test } from "node:test";\ntest("nothing", () => {});\n' });
      return triageReport();
    },
    (req) => {
      reproTest(req);
      return triageReport();
    },
    (req) => writeFiles(req.cwd, { "src/add.js": "export const add = (a, b) => a + b;\n" }),
  ]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["triage"] }, deps);
  assert.equal(run.status, "passed");
  assert.equal(run.stages[0]!.attempts.length, 2);
  assert.match(runner.calls[1]!.prompt, /passes on the current code, so your test doesn't reproduce the bug/);
});

test("a bug the triager can't reproduce stops the run before any fix", async () => {
  const { runner, deps, target } = await setup([
    (req) => {
      reproTest(req);
      return triageReport(false);
    },
    (req) => {
      reproTest(req);
      return triageReport(false);
    },
  ]);
  const run = await runPipeline({ target, kind: "bug", request: "x", crew: ["triage"] }, deps);
  assert.equal(run.status, "failed");
  assert.equal(runner.calls.length, 2, "nobody tried to fix an unproven bug");
});

test("triage only applies to bug runs", async () => {
  const { runner, deps, target } = await setup([fix]);
  const run = await runPipeline({ target, kind: "feature", request: "x", crew: ["triage"] }, deps);
  assert.equal(run.status, "passed");
  assert.deepEqual(run.crew, []);
  assert.equal(runner.calls[0]!.role.name, "backend");
});

// ── security-auditor ─────────────────────────────────────

test("critical or high security findings go back to the implementer as a harden step", async () => {
  const { runner, deps, target } = await setup([
    fix,
    () => ({
      structured: {
        verdict: "fix_required",
        summary: "One injection risk.",
        findings: [
          { severity: "high", category: "injection", file: "src/add.js", line: 1, issue: "Input is passed to eval().", fix: "Parse numbers instead." },
          { severity: "low", category: "unsafe-default", issue: "No input length limit." },
        ],
      },
    }),
    (req) => writeFiles(req.cwd, { "src/add.js": "// hardened\nexport const add = (a, b) => Number(a) + Number(b);\n" }),
  ]);

  const run = await runPipeline({ target, kind: "feature", request: "x", crew: ["security"] }, deps);

  assert.equal(run.status, "passed");
  assert.deepEqual(run.stages.map((s) => [s.name, s.status]), [
    ["implement", "passed"],
    ["security", "failed"],
    ["harden", "passed"],
  ]);
  assert.equal(runner.calls[1]!.role.name, "security-auditor");
  assert.equal(runner.calls[1]!.lane, "none");
  assert.equal(runner.calls[2]!.resumeSessionId, "session-backend");
  assert.match(runner.calls[2]!.prompt, /\[high · injection\] src\/add\.js:1: Input is passed to eval\(\)\.\n {2}→ Parse numbers instead\./);
  assert.match(await git(["log", "-1", "--format=%s", run.branch], run.repo), /^shipyard\(harden\)/);
});

test("medium and low security findings alone pass", async () => {
  const { runner, deps, target } = await setup([
    fix,
    () => ({ structured: { verdict: "pass", summary: "Fine.", findings: [{ severity: "medium", category: "input-validation", issue: "No limit." }] } }),
  ]);
  const run = await runPipeline({ target, kind: "feature", request: "x", crew: ["security"] }, deps);
  assert.equal(run.status, "passed");
  assert.equal(runner.calls.length, 2);
});

// ── dependency-updater ───────────────────────────────────

test("a deps run is implemented by the dependency-updater, may change nothing, and skips plan and triage", async () => {
  const { runner, deps, target } = await setup([() => ({ summary: "Everything is already current." })]);
  const run = await runPipeline({ target, kind: "deps", request: "update dependencies", crew: ["triage", "plan"], implementer: "frontend" }, deps);
  assert.equal(run.status, "passed");
  assert.equal(run.implementer, "dependency-updater");
  assert.deepEqual(run.crew, []);
  assert.equal(runner.calls[0]!.role.name, "dependency-updater");
  assert.match(runner.calls[0]!.prompt, /Dependency update request:/);
  assert.equal(run.stages[0]!.commit, undefined, "nothing to commit when everything is current");
});

test("a deps run with upgrades is checked by the rest of the crew", async () => {
  const { runner, deps, target } = await setup([
    (req) => {
      const pkg = JSON.parse(readFileSync(join(req.cwd, "package.json"), "utf8"));
      writeFiles(req.cwd, { "package.json": JSON.stringify({ ...pkg, dependencies: { leftpad: "^1.1.0" } }) });
      return { summary: "leftpad 1.0.0 -> 1.1.0 (routine)" };
    },
    () => ({ structured: { verdict: "pass", summary: "No known vulnerabilities.", findings: [] } }),
    // The tiny repo's add() is deliberately broken; this run is about dependencies, so check something else.
    (req) => writeFiles(req.cwd, { "e2e/smoke2.e2e.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("loads", () => assert.equal(typeof add, "function"));\n' }),
  ]);
  const run = await runPipeline({ target, kind: "deps", request: "update dependencies", crew: ["security", "e2e"] }, deps);
  assert.equal(run.status, "passed");
  assert.deepEqual(runner.calls.map((c) => c.role.name), ["dependency-updater", "security-auditor", "e2e-tester"]);
  assert.match(runner.calls[2]!.prompt, /main paths still work after the upgrades/);
});

test("lanes for the new roles", () => {
  assert.equal(inLane("src/app.js", "none"), false);
  for (const ok of ["README.md", "docs/api/endpoints.md", "CHANGELOG", "guide.mdx"]) assert.equal(inLane(ok, "docs"), true, ok);
  for (const no of ["src/app.js", "package.json", "test/a.test.js"]) assert.equal(inLane(no, "docs"), false, no);
  for (const ok of ["package.json", "packages/web/package.json", "pnpm-lock.yaml", "pyproject.toml", "Cargo.toml", "CHANGELOG.md", "RELEASE_NOTES.md"]) {
    assert.equal(inLane(ok, "release"), true, ok);
  }
  for (const no of ["src/version.ts", "README.md", "docs/x.md"]) assert.equal(inLane(no, "release"), false, no);
  const verdict = checkToolUse("Write", { file_path: "/w/src/a.js" }, { root: "/w", lane: "none" });
  assert.equal(verdict.allowed, false);
  assert.match((verdict as { reason: string }).reason, /read-only/);
});
