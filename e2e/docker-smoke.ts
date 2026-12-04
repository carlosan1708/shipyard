import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test as base } from "@playwright/test";
import type { AgentRunner } from "../src/agent.ts";
import { parseConfig } from "../src/config.ts";
import { dockerProjectCheck, requireDockerChecks } from "../src/docker-check.ts";
import { DEMO_APP_DIR } from "../src/eval.ts";
import { git } from "../src/exec.ts";
import { loadRoles } from "../src/roles.ts";
import { RunStore } from "../src/store.ts";
import { RunManager } from "../src/ui/manager.ts";
import { startUiServer } from "../src/ui/server.ts";
import { initRepoWithCommit } from "../src/worktree.ts";

const execute = promisify(execFile);
const image = "node:22-bookworm-slim";
const test = base.extend<{ fixture: { repo: string; workspace: string } }>({
  fixture: async ({}, use) => {
    const workspace = await mkdtemp(join(tmpdir(), "shipyard-docker-smoke-"));
    try {
      const repo = join(workspace, "demo-shop");
      await cp(DEMO_APP_DIR, repo, { recursive: true });
      await initRepoWithCommit(repo);
      await use({ repo, workspace });
    } finally {
      await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
    }
  },
});

test.beforeAll(async () => {
  await requireDockerChecks();
});

test("reopening Shipyard after a crash resumes the real Docker check without another agent turn", async ({ page, fixture: { repo, workspace } }) => {
  const marker = `shipyard-crash-${randomUUID()}`;
  const title = "Recover an interrupted Docker check";
  const calls = join(workspace, "agent-calls.txt");
  const script = `
    import { appendFile, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { parseConfig } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)};
    import { loadRoles } from ${JSON.stringify(new URL("../src/roles.ts", import.meta.url).href)};
    import { RunManager } from ${JSON.stringify(new URL("../src/ui/manager.ts", import.meta.url).href)};
    import { startUiServer } from ${JSON.stringify(new URL("../src/ui/server.ts", import.meta.url).href)};
    const config = parseConfig(${JSON.stringify({ worktreeRoot: "worktrees", runsDir: "runs", targets: { sample: {
      path: repo, test: `node interrupted-check.cjs ${marker}`, checksDocker: { image },
    } } })}, ${JSON.stringify(workspace)});
    const runner = { async run({ cwd }) {
      await appendFile(${JSON.stringify(calls)}, 'called\\n');
      await writeFile(join(cwd, 'interrupted-check.cjs'), "setTimeout(() => console.log('verified after reopening'), 9000);\\n");
      return { ok: true, costUsd: 0, turns: 1, durationMs: 0, summary: 'Added a project check.' };
    } };
    const manager = new RunManager({ config, roles: loadRoles(), runner, codexRunner: runner });
    const server = await startUiServer({ manager, config, demo: true });
    process.on('message', async () => { await Promise.all([manager.shutdown(), server.close()]); process.disconnect(); });
    process.send(server.url);
  `;
  const workers: Array<{ child: ReturnType<typeof spawn>; exited: Promise<unknown> }> = [];
  async function openWorker() {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
    const exited = once(child, "exit");
    workers.push({ child, exited });
    const url = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(15_000) }).then(([value]) => String(value)),
      exited.then(([code]) => { throw new Error(`Shipyard exited before starting its test server (${code})`); })]);
    return { child, exited, url };
  }
  try {
    const first = await openWorker();
    await page.goto(first.url);
    const started = await page.request.post(new URL("/api/runs", first.url).href, { data: {
      target: "sample", kind: "feature", provider: "codex", request: title, crew: [], checkpoints: ["implement"],
    } });
    expect(started.status()).toBe(201);
    const { id } = await started.json() as { id: string };
    await page.getByRole("list", { name: "Run history" }).getByRole("button", { name: new RegExp(title) }).click();
    await expect.poll(() => testContainers(marker), { timeout: 15_000 }).toHaveLength(1);
    const update = page.getByRole("region", { name: "Run update" });
    await expect(update.getByRole("heading", { name: "Running tests in Docker" })).toBeVisible();
    await expect(update.getByText(/\d+s elapsed/)).toBeVisible();
    const [interruptedContainer] = await testContainers(marker, true);
    first.child.kill("SIGKILL");
    await first.exited;

    const reopened = await openWorker();
    await page.goto(`${reopened.url}#run/${id}`);
    await expect(update.getByRole("heading", { name: "Run interrupted", exact: true })).toBeVisible();
    await expect(update).toContainText("Shipyard will recheck the saved edits");
    await update.getByRole("button", { name: "Resume run", exact: true }).click();
    await page.getByRole("region", { name: "Run action" }).getByRole("button", { name: "Resume run", exact: true }).click();
    await expect.poll(() => testContainers(marker, true)).not.toContain(interruptedContainer);
    const approval = page.getByRole("article", { name: "Approval", exact: true }).getByRole("button", { name: "Approve", exact: true });
    await expect(approval).toBeVisible({ timeout: 25_000 });
    await approval.click();
    await expect(update.getByRole("heading", { name: "Run complete", exact: true })).toBeVisible({ timeout: 25_000 });
    await expect(update).toContainText("1 of 1 recorded checks passed. Ran in Docker.");
    expect(await readFile(calls, "utf8")).toBe("called\n");
    expect(await testContainers(marker, true)).toEqual([]);
    expect(interruptedContainer).toBeTruthy();
  } finally {
    for (const { child, exited } of workers.reverse()) {
      if (child.connected) child.send("shutdown");
      await exited;
    }
    const leftover = await testContainers(marker, true);
    if (leftover.length) await execute("docker", ["container", "rm", "--force", "--volumes", ...leftover], { timeout: 15_000 });
  }
});

test("Docker sees a test fail and then pass before it is committed", async ({ fixture: { repo } }) => {
  const testFile = "test/docker-worktree.test.js";
  const title = "reads a new test from the worktree";
  const writeTest = (expected: number) => writeFile(join(repo, testFile), `
import assert from "node:assert/strict";
import { test } from "node:test";
test(${JSON.stringify(title)}, () => assert.equal(42, ${expected}));
`);

  await writeTest(0);
  const failed = await dockerProjectCheck("npm test", repo, { image });
  expect(failed.code, failed.output).toBe(1);
  expect(failed.output).toMatch(new RegExp(`^not ok \\d+ - ${title}$`, "m"));

  await writeTest(42);
  const passed = await dockerProjectCheck("npm test", repo, { image });
  expect(passed.code, passed.output).toBe(0);
  expect(passed.output).toMatch(new RegExp(`^ok \\d+ - ${title}$`, "m"));
  expect(await git(["status", "--short"], repo)).toBe(`?? ${testFile}`);
});

async function testContainers(marker: string, includeStopped = false): Promise<string[]> {
  const { stdout } = await execute("docker", ["container", "ls", ...(includeStopped ? ["--all"] : []), "--no-trunc",
    "--filter", "name=shipyard-check-", "--format", "{{.ID}}\t{{.Command}}"], { timeout: 8_000 });
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [id, command] = line.split("\t", 2);
    return id && /^[a-f0-9]{64}$/.test(id) && command?.includes(marker) ? [id] : [];
  });
}

test("Docker installs in a disposable copy and the project can use loopback without external networking", async ({ fixture: { repo } }) => {
  await writeFile(join(repo, ".gitignore"), ".env.local\n");
  await writeFile(join(repo, ".env.local"), "SYNTHETIC_SAMPLE=never-copy\n");
  await writeFile(join(repo, "original.txt"), "host content");
  await writeFile(join(repo, "setup-example.cjs"), `
const fs = require('node:fs');
fs.writeFileSync('installed.txt', 'dependency installed');
`);
  await writeFile(join(repo, "check-example.cjs"), `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
assert.equal(fs.readFileSync('installed.txt', 'utf8'), 'dependency installed');
assert.equal(fs.existsSync('.git'), false);
assert.equal(fs.existsSync('.env.local'), false);
assert.equal(Object.values(os.networkInterfaces()).flat().every(entry => entry?.internal), true);
fs.writeFileSync('original.txt', 'temporary container content');
const server = http.createServer((req, res) => res.end('local response'));
server.listen(0, '127.0.0.1', async () => {
  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port);
    assert.equal(await response.text(), 'local response');
    console.log('setup, loopback, and isolation verified');
  } finally { server.close(); }
});
`);

  const checked = await dockerProjectCheck("node check-example.cjs", repo, { image, install: "node setup-example.cjs" });
  expect(checked.code, checked.output).toBe(0);
  expect(checked.output).toContain("setup, loopback, and isolation verified");
  expect(await readFile(join(repo, "original.txt"), "utf8")).toBe("host content");
  await expect(readFile(join(repo, "installed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("Docker can mount a Shipyard snapshot in a temporary path containing spaces and commas", async ({ fixture: { repo, workspace } }) => {
  const checkout = join(workspace, "project checkout, example");
  const temp = join(workspace, "temporary files, example");
  await rename(repo, checkout);
  await mkdir(temp);
  await writeFile(join(checkout, "sample file.txt"), "loaded from a path with spaces and a comma");
  const command = `node -e 'console.log(require("node:fs").readFileSync("sample file.txt", "utf8"))'`;
  const script = `
    import { dockerProjectCheck } from ${JSON.stringify(new URL("../src/docker-check.ts", import.meta.url).href)};
    const checked = await dockerProjectCheck(${JSON.stringify(command)}, ${JSON.stringify(checkout)}, { image: ${JSON.stringify(image)} });
    console.log(JSON.stringify(checked));
  `;
  const { stdout } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp }, timeout: 35_000,
  });
  expect(JSON.parse(stdout)).toMatchObject({ code: 0, output: expect.stringContaining("loaded from a path with spaces and a comma") });
});

test("the real check still uses the setup image after its temporary tag disappears", async ({ fixture: { repo } }) => {
  const marker = `shipyard-image-${randomUUID()}`;
  const tag = `shipyard-docker-fixture:${marker}`;
  // Tag only the test fixture. Its original cache entry keeps the image available by ID.
  const base = await dockerProjectCheck("true", repo, { image });
  expect(base.code, base.output).toBe(0);
  await execute("docker", ["image", "tag", image, tag], { timeout: 8_000 });
  let tagged = true;
  const check = dockerProjectCheck("node -p 'process.version'", repo, {
    image: tag,
    install: `node -e 'setTimeout(() => {}, 8000)' ${marker}`,
  }, 25_000);
  try {
    await expect.poll(() => testContainers(marker), { timeout: 8_000 }).toHaveLength(1);
    await execute("docker", ["image", "rm", tag], { timeout: 8_000 });
    tagged = false;
    expect(await testContainers(marker)).toHaveLength(1);
    const result = await check;
    expect(result.code, result.output).toBe(0);
    expect(result.output).toMatch(/^v22\./);
    expect(await testContainers(marker, true)).toEqual([]);
  } finally {
    await check.catch(() => undefined);
    if (tagged) await execute("docker", ["image", "rm", tag], { timeout: 8_000 });
  }
});

test("a real Docker check that reaches its time limit removes the container", async ({ fixture: { repo } }) => {
  const marker = `shipyard-timeout-${randomUUID()}`;
  await writeFile(join(repo, "timed-check.cjs"), "setTimeout(() => {}, 60000);\n");
  const check = dockerProjectCheck(`node timed-check.cjs ${marker}`, repo, { image }, 12_000);
  try {
    await expect.poll(() => testContainers(marker), { timeout: 8_000 }).toHaveLength(1);
    const result = await check;
    expect(result.timedOut).toBe(true);
    expect(result.code).toBe(124);
    expect(await testContainers(marker, true)).toEqual([]);
  } finally {
    await check.catch(() => undefined);
    const leftover = await testContainers(marker, true);
    if (leftover.length) await execute("docker", ["container", "rm", "--force", "--volumes", ...leftover], { timeout: 15_000 });
  }
});

test("stopping one real Docker check leaves a concurrent check running in its own container", async ({ fixture: { repo } }) => {
  const stoppedMarker = `shipyard-stopped-${randomUUID()}`;
  const completingMarker = `shipyard-completes-${randomUUID()}`;
  const stop = new AbortController();
  const stopped = dockerProjectCheck(`node -e 'setInterval(() => {}, 1000)' ${stoppedMarker}`, repo, { image }, 45_000, stop.signal);
  const completing = dockerProjectCheck(`node -e 'setTimeout(() => console.log(process.argv[1]), 12000)' ${completingMarker}`, repo, { image }, 45_000);
  try {
    await expect.poll(async () => Promise.all([testContainers(stoppedMarker), testContainers(completingMarker)]), { timeout: 10_000 })
      .toEqual([[expect.any(String)], [expect.any(String)]]);
    stop.abort();
    expect(await stopped).toMatchObject({ code: 130, timedOut: false, output: "Docker project check cancelled." });
    expect(await testContainers(stoppedMarker, true)).toEqual([]);
    expect(await testContainers(completingMarker)).toHaveLength(1);
    const result = await completing;
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain(completingMarker);
    expect(await testContainers(completingMarker, true)).toEqual([]);
  } finally {
    stop.abort();
    await Promise.allSettled([stopped, completing]);
    const leftover = (await Promise.all([testContainers(stoppedMarker, true), testContainers(completingMarker, true)])).flat();
    if (leftover.length) await execute("docker", ["container", "rm", "--force", "--volumes", ...leftover], { timeout: 15_000 });
  }
});

test("a dependency setup failure keeps its diagnostic and skips the test command", async ({ fixture: { repo } }) => {
  await writeFile(join(repo, "setup-failure.cjs"), "console.error('setup fixture failed'); process.exit(17);\n");
  await writeFile(join(repo, "must-not-run.cjs"), "console.error('test ran'); process.exit(23);\n");
  await expect(dockerProjectCheck("node must-not-run.cjs", repo, { image, install: "node setup-failure.cjs" }))
    .rejects.toThrow(/dependency setup failed \(exit 17\).*setup fixture failed/s);
});

test("Stop run removes the real Docker container and leaves recoverable SQLite history", async ({ page, fixture: { repo, workspace } }) => {
  const marker = `shipyard-smoke-${randomUUID()}`;
  const title = "Docker smoke cancellation";
  const config = parseConfig({ worktreeRoot: "worktrees", runsDir: "runs", targets: { "demo-shop": {
    path: repo, test: `node -e 'setTimeout(() => {}, 60000)' ${marker}`, checksDocker: { image },
  } } }, workspace);
  const runner: AgentRunner = {
    async run({ cwd }) {
      await writeFile(join(cwd, "docker-smoke.txt"), "A scripted change to trigger project checks.\n");
      return { ok: true, costUsd: 0, turns: 1, durationMs: 0, summary: "Created a test file." };
    },
  };
  const manager = new RunManager({ config, roles: loadRoles(), runner });
  const server = await startUiServer({ manager, config, demo: true });
  try {
    await page.goto(server.url);
    await expect(page.getByRole("banner").getByRole("status")).toHaveText("Live");
    const started = await page.request.post(new URL("/api/runs", server.url).href, { data: {
      target: "demo-shop", kind: "feature", request: title, crew: [], checkpoints: [],
    } });
    expect(started.status()).toBe(201);
    const { id: runId } = await started.json() as { id: string };
    await page.getByRole("complementary", { name: "Runs" }).getByRole("button", { name: /Docker smoke cancellation/ }).click();
    const chat = page.getByRole("log", { name: "Conversation" });
    await expect(chat).toBeVisible();
    let running: string[] = [];
    await expect.poll(async () => {
      running = await testContainers(marker);
      return running;
    }, { timeout: 45_000 }).toHaveLength(1);
    const id = running[0]!;

    await page.getByRole("region", { name: "Run controls" }).getByRole("button", { name: "Stop run", exact: true }).click();
    await chat.getByRole("region", { name: "Run action" }).getByRole("button", { name: "Confirm stop", exact: true }).click();
    await expect(chat.getByRole("heading", { name: "Run stopped", exact: true })).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => {
      const { stdout } = await execute("docker", ["container", "ls", "--all", "--quiet", "--filter", `id=${id}`], { timeout: 8_000 });
      return stdout.trim();
    }).toBe("");
    const reopened = new RunStore(config.runsDir);
    try {
      const saved = reopened.get(runId);
      expect(saved?.status).toBe("stopped");
      expect(saved?.worktree).toBeTruthy();
      expect(await readFile(join(saved!.worktree, "docker-smoke.txt"), "utf8")).toContain("scripted change");
      const events = reopened.events(runId);
      expect(events.some((event) => event.type === "gate_start" && event.runner === "docker")).toBe(true);
      expect(events.some((event) => event.type === "stop_requested")).toBe(true);
    } finally { reopened.close(); }
  } finally {
    try {
      await Promise.all([manager.shutdown(), server.close()]);
    } finally {
      const leftover = await testContainers(marker, true);
      if (leftover.length) await execute("docker", ["container", "rm", "--force", "--volumes", ...leftover], { timeout: 15_000 });
    }
  }
});

test("after losing Docker during stop, resuming cleans up the previous container before running more code", async ({ page, fixture: { repo, workspace } }) => {
  const marker = `shipyard-cleanup-${randomUUID()}`;
  const title = "Docker cleanup recovery";
  const config = parseConfig({ worktreeRoot: "worktrees", runsDir: "runs", targets: { sample: {
    path: repo, test: `node cleanup-check.cjs ${marker}`, checksDocker: { image },
  } } }, workspace);
  let calls = 0;
  const runner: AgentRunner = {
    async run({ cwd }) {
      calls++;
      if (calls > 1 && (await testContainers(marker, true)).length) throw new Error("An earlier container was still running");
      await writeFile(join(cwd, "cleanup-check.cjs"), calls === 1 ? "setInterval(() => {}, 1000);\n" : "console.log('resume passed');\n");
      return { ok: true, costUsd: 0, turns: 1, durationMs: 0, summary: "Wrote a scripted check." };
    },
  };
  const manager = new RunManager({ config, roles: loadRoles(), runner });
  const server = await startUiServer({ manager, config, demo: true });
  const originalContext = process.env.DOCKER_CONTEXT;
  const restoreContext = () => {
    if (originalContext === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = originalContext;
  };
  try {
    await page.goto(server.url);
    const response = await page.request.post(new URL("/api/runs", server.url).href, { data: {
      target: "sample", kind: "feature", request: title, crew: [], checkpoints: [],
    } });
    expect(response.status()).toBe(201);
    const { id } = await response.json() as { id: string };
    await page.getByRole("list", { name: "Run history" }).getByRole("button", { name: new RegExp(title) }).click();
    await expect.poll(() => testContainers(marker), { timeout: 20_000 }).toHaveLength(1);

    process.env.DOCKER_CONTEXT = `shipyard-missing-context-${randomUUID()}`;
    await page.getByRole("region", { name: "Run controls" }).getByRole("button", { name: "Stop run", exact: true }).click();
    const action = page.getByRole("region", { name: "Run action" });
    await action.getByRole("button", { name: "Confirm stop", exact: true }).click();
    const update = page.getByRole("region", { name: "Run update" });
    await expect(update.getByRole("heading", { name: "Run stopped", exact: true })).toBeVisible();
    await expect(update).toContainText("Docker couldn’t remove the test container.");
    const stopped = manager.store.get(id);
    expect(stopped?.dockerCleanup).toMatch(/^shipyard-check-/);

    restoreContext();
    expect(await testContainers(marker, true)).toHaveLength(1);
    await update.getByRole("button", { name: "Resume run", exact: true }).click();
    await action.getByRole("button", { name: "Resume run", exact: true }).click();
    await expect(update.getByRole("heading", { name: "Run complete", exact: true })).toBeVisible({ timeout: 20_000 });
    expect(await testContainers(marker, true)).toEqual([]);
    const finished = manager.store.get(id);
    expect(finished?.worktree).toBe(stopped?.worktree);
    expect(finished?.dockerCleanup).toBeUndefined();
    expect(calls).toBe(2);
  } finally {
    restoreContext();
    try { await Promise.all([manager.shutdown(), server.close()]); }
    finally {
      const leftover = await testContainers(marker, true);
      if (leftover.length) await execute("docker", ["container", "rm", "--force", "--volumes", ...leftover], { timeout: 15_000 });
    }
  }
});

test("a failed Docker check can verify saved edits and finish the same run without another agent call", async ({ page, fixture: { repo, workspace } }) => {
  const title = "Recover saved Docker edits";
  const marker = `shipyard-recheck-${randomUUID()}`;
  const config = parseConfig({ maxGateRetries: 0, worktreeRoot: "worktrees", runsDir: "runs", targets: { "demo-shop": {
    path: repo, test: `node docker-recovery.cjs ${marker}`, checksDocker: { image },
  } } }, workspace);
  const checkFile = "docker-recovery.cjs";
  let agentCalls = 0;
  const runner: AgentRunner = {
    async run({ cwd }) {
      agentCalls++;
      await writeFile(join(cwd, checkFile), "console.error('saved Docker edit failed'); process.exit(23);\n");
      return { ok: true, costUsd: 0, turns: 1, durationMs: 0, summary: "Created a recoverable change." };
    },
  };
  const manager = new RunManager({ config, roles: loadRoles(), runner });
  const server = await startUiServer({ manager, config, demo: true });
  try {
    await page.goto(server.url);
    const started = await page.request.post(new URL("/api/runs", server.url).href, { data: {
      target: "demo-shop", kind: "feature", request: title, crew: [], checkpoints: [],
    } });
    expect(started.status()).toBe(201);
    const { id } = await started.json() as { id: string };
    const failed = await manager.whenDone(id);
    expect(failed?.status).toBe("failed");
    expect(failed?.stages[0]?.attempts[0]?.gates[0]).toMatchObject({ runner: "docker", code: 23 });
    await page.getByRole("complementary", { name: "Runs" }).getByRole("button", { name: new RegExp(title) }).click();

    const update = page.getByRole("region", { name: "Run update" });
    const action = page.getByRole("region", { name: "Run action" });
    const recheck = update.getByRole("button", { name: "Check saved edits", exact: true });
    const continueRun = update.getByRole("button", { name: "Continue run", exact: true });
    await expect(recheck).toBeVisible();
    await expect(update).toContainText("The previous Docker check failed (exit code 23).");
    await expect(update).toContainText("saved Docker edit failed");
    const edited = join(failed!.worktree, checkFile);
    await recheck.click();
    const checkSavedEdits = action.getByRole("button", { name: "Check saved edits", exact: true });

    await writeFile(edited, "setTimeout(() => console.log('check with concurrent edit'), 5000);\n");
    const previousContext = process.env.DOCKER_CONTEXT;
    process.env.DOCKER_CONTEXT = `shipyard-missing-context-${randomUUID()}`;
    try {
      await checkSavedEdits.click();
      await expect(action.getByRole("alert")).toContainText("Could not run the project check in Docker");
      await expect(checkSavedEdits).toBeEnabled();
    } finally {
      if (previousContext === undefined) delete process.env.DOCKER_CONTEXT;
      else process.env.DOCKER_CONTEXT = previousContext;
    }

    await checkSavedEdits.click();
    await expect.poll(() => testContainers(marker), { timeout: 15_000 }).toHaveLength(1);
    await writeFile(edited, "console.log('first saved correction');\n");
    await expect(action.getByRole("alert")).toContainText("The run or worktree changed during verification");
    expect(manager.store.get(id)?.verification).toBeUndefined();
    await checkSavedEdits.click();
    await expect(continueRun).toBeVisible();

    // A later edit invalidates verification of the previous snapshot.
    await writeFile(edited, "console.log('final saved correction');\n");
    await page.reload();
    await expect(recheck).toBeVisible();
    await expect(continueRun).toHaveCount(0);
    await recheck.click();
    await checkSavedEdits.click();
    await continueRun.click();
    await action.getByRole("button", { name: "Continue this run", exact: true }).click();
    await expect(update.getByRole("heading", { name: "Run complete", exact: true })).toBeVisible();
    await expect(update.getByRole("button", { name: "View changes", exact: true })).toBeVisible();
    await expect(update.getByText("1 of 1 recorded checks passed. Ran in Docker.")).toBeVisible();

    const saved = manager.store.get(id);
    expect(saved?.status).toBe("passed");
    expect(saved?.worktree).toBe(failed?.worktree);
    expect(saved?.stages[0]?.commit).toBeTruthy();
    const lastGate = saved?.stages[0]?.attempts.at(-1)?.gates[0];
    expect(lastGate).toMatchObject({ runner: "docker", code: 0 });
    expect(lastGate?.outputTail).toContain("final saved correction");
    expect(agentCalls).toBe(1);
  } finally { await Promise.all([manager.shutdown(), server.close()]); }
});

for (const provider of ["claude", "codex"] as const) {
  test(`${provider} can resume from the dashboard after the Docker engine becomes available`, async ({ page, fixture: { repo, workspace } }) => {
    const title = `Docker preflight recovery with ${provider}`;
    const config = parseConfig({ worktreeRoot: "worktrees", runsDir: "runs", targets: { sample: {
      path: repo, test: "node preflight-check.cjs", checksDocker: { image },
    } } }, workspace);
    let calls = 0;
    const runner: AgentRunner = {
      async run({ cwd }) {
        calls++;
        await writeFile(join(cwd, "preflight-check.cjs"), "console.log('Docker available after recovery');\n");
        return { ok: true, costUsd: 0, turns: 1, durationMs: 0, summary: "Added a passing project check." };
      },
    };
    const manager = new RunManager({ config, roles: loadRoles(), runner, codexRunner: runner });
    const server = await startUiServer({ manager, config, demo: true });
    const originalContext = process.env.DOCKER_CONTEXT;
    const restoreContext = () => {
      if (originalContext === undefined) delete process.env.DOCKER_CONTEXT;
      else process.env.DOCKER_CONTEXT = originalContext;
    };
    try {
      await page.goto(server.url);
      await expect(page.getByRole("banner").getByRole("status")).toHaveText("Live");
      // The worker process uses a nonexistent context to simulate losing Docker between opening the dashboard and starting a run.
      process.env.DOCKER_CONTEXT = `shipyard-missing-context-${randomUUID()}`;
      const response = await page.request.post(new URL("/api/runs", server.url).href, { data: {
        target: "sample", kind: "feature", request: title, provider, crew: [], checkpoints: [],
      } });
      expect(response.status()).toBe(201);
      const { id } = await response.json() as { id: string };
      const failed = await manager.whenDone(id);
      expect(failed).toMatchObject({ provider, status: "error", stages: [] });
      expect(failed?.error).toContain("Could not run the project check in Docker");
      expect(calls).toBe(0);

      await page.getByRole("list", { name: "Run history" }).getByRole("button", { name: new RegExp(title) }).click();
      const update = page.getByRole("region", { name: "Run update" });
      await expect(update.getByRole("heading", { name: "Docker needs attention", exact: true })).toBeVisible();
      await expect(update).toContainText("Start Docker with Linux containers");
      restoreContext();
      await update.getByRole("button", { name: "Check Docker and resume", exact: true }).click();
      await page.getByRole("region", { name: "Run action" }).getByRole("button", { name: "Resume run", exact: true }).click();
      await expect(update.getByRole("heading", { name: "Run complete", exact: true })).toBeVisible();
      await expect(update.getByRole("button", { name: "View changes", exact: true })).toBeVisible();

      const saved = manager.store.get(id);
      expect(saved).toMatchObject({ provider, status: "passed", worktree: failed?.worktree });
      expect(saved?.stages[0]?.attempts[0]?.gates[0]).toMatchObject({ runner: "docker", code: 0 });
      expect(calls).toBe(1);
    } finally {
      restoreContext();
      await Promise.all([manager.shutdown(), server.close()]);
    }
  });
}
