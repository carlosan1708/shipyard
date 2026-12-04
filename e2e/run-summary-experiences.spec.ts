import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import { parseConfig } from "../src/config.ts";
import { loadRoles } from "../src/roles.ts";
import type { GateRecord, RunRecord, RunStatus } from "../src/store.ts";
import { DemoRunner } from "../src/ui/demo.ts";
import { RunManager, type InboxItem, type LiveMessage } from "../src/ui/manager.ts";
import { startUiServer } from "../src/ui/server.ts";

const oldTime = "2025-01-02T10:00:00.000Z";
const finishedTime = "2025-01-02T10:10:00.000Z";
const head = "0123456789abcdef0123456789abcdef01234567";
const gate: GateRecord = {
  command: "npm test", code: 1, durationMs: 1000, timedOut: false,
  outputTail: "AssertionError: expected the delivered version\n    at internalSnippet (fixtures/check.js:14:9)",
};

type Scenario = {
  save: (run: RunRecord) => void;
  emit: (message: LiveMessage) => void;
  record: (id: string, status: RunStatus) => RunRecord;
  open: (runId: string) => Promise<void>;
  snapshot: (active: string[], inbox?: InboxItem[]) => void;
};

const test = base.extend<{ scenario: Scenario }>({
  scenario: async ({ page }, use, info) => {
    const root = info.outputPath("workspace");
    await mkdir(root, { recursive: true });
    const config = parseConfig({
      runsDir: "runs", worktreeRoot: "worktrees",
      targets: { sample: { path: root, test: "npm test" } },
    }, root);
    const manager = new RunManager({ config, roles: loadRoles(), runner: new DemoRunner() });
    const server = await startUiServer({ manager, config, demo: true });
    let active: string[] = [];
    let inbox: InboxItem[] = [];
    try {
      await page.route("**/api/state", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), active, inbox } });
      });
      await use({
        record: (id, status) => ({
          id, status, kind: "feature", target: "sample", request: `Revise the design for ${id}`,
          tags: [], createdAt: oldTime, ...(status !== "running" ? { finishedAt: finishedTime, completionRead: false } : {}),
          repo: root, branch: `shipyard/${id}`, worktree: root, baseSha: head,
          stages: [],
          totals: { costUsd: 0, durationMs: 1000, turns: 1, attempts: 1, reviewWaitMs: 0 },
        }),
        save: (run) => manager.store.save(run),
        emit: (message) => { manager.bus.emit("message", message); },
        open: async (id) => {
          await page.goto(server.url);
          await page.getByRole("complementary", { name: "Runs" }).getByRole("button", { name: new RegExp(`Revise the design for ${id}`) }).click();
          await expect(page.getByRole("banner").getByRole("status")).toHaveText("Live");
        },
        snapshot: (runs, items = []) => {
          active = runs;
          inbox = items;
        },
      });
    } finally {
      await Promise.all([manager.shutdown(), server.close()]);
    }
  },
});

function openRunControls(page: Page) {
  return {
    update: page.getByRole("log", { name: "Conversation" }).getByRole("region", { name: "Run update" }),
    side: page.getByRole("complementary", { name: "Run progress" }),
    composer: page.getByRole("textbox", { name: "Message" }),
    inbox: page.getByRole("banner").getByRole("button", { name: /^Inbox\b/ }),
  };
}

function actionRequests(page: Page): string[] {
  const submissions: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/")) {
      submissions.push(new URL(request.url()).pathname);
    }
  });
  return submissions;
}

test("saved chat search finds message text and storage can create a local database backup", async ({ scenario, page }) => {
  const run = scenario.record("storage-run", "passed");
  scenario.save(run);
  await scenario.open(run.id);
  const chats = page.getByRole("region", { name: "Chats" });
  const save = async (...messages: string[]) => {
    const url = new URL(`/api/chat/history/${randomUUID()}`, page.url());
    const result = await page.request.patch(url.href, { data: {
      messages: messages.map((content) => ({ id: randomUUID(), role: "user", content })),
    } });
    expect(result.ok()).toBe(true);
  };
  await save("Dashboard redesign", "Ágil means keeping the pagination independent for every column.");
  await save("Deployment notes", "Approve the revision.");
  await chats.getByRole("button", { name: "Search", exact: true }).click();
  await chats.getByRole("searchbox", { name: "Search saved chats" }).fill("pagination independent");
  await expect(chats.getByRole("button", { name: "Dashboard redesign" })).toBeVisible();
  await expect(chats.getByRole("button", { name: "Deployment notes" })).toHaveCount(0);
  await chats.getByRole("searchbox", { name: "Search saved chats" }).fill("ágil");
  await expect(chats.getByRole("button", { name: "Dashboard redesign" })).toBeVisible();
  await chats.getByRole("searchbox", { name: "Search saved chats" }).press("Escape");
  await expect(chats.getByRole("button", { name: "Deployment notes" })).toBeVisible();

  await chats.getByRole("button", { name: "Storage", exact: true }).click();
  const storage = page.getByRole("dialog", { name: "History storage" });
  await expect(storage.getByText(/SQLite · 1 run · /)).toBeVisible();
  await storage.getByRole("button", { name: "Back up database" }).click();
  await expect(storage.getByText("Backup saved on this computer")).toBeVisible();
  await expect(storage.getByText(/\.history-backups.*\.sqlite3/)).toBeVisible();
});

test("the run list archives a selection or all finished runs and can restore a selection", async ({ scenario, page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const running = scenario.record("still-running", "running");
  for (const run of [running, scenario.record("first-finished", "passed"), scenario.record("second-finished", "stopped")]) {
    scenario.save(run);
  }
  scenario.snapshot([running.id]);
  await scenario.open(running.id);
  const runs = page.getByRole("complementary", { name: "Runs" });
  const history = runs.getByRole("list", { name: "Run history" });
  const row = (name: string) => history.getByRole("button", { name: new RegExp(`Revise the design for ${name}`) });
  await runs.getByRole("button", { name: "Manage runs" }).click();
  await expect(runs.getByRole("checkbox", { name: /still-running/ })).toHaveCount(0);
  await runs.getByRole("searchbox", { name: "Search runs" }).fill("first-finished");
  await runs.getByRole("checkbox", { name: "Select shown" }).check();
  await runs.getByRole("button", { name: "Archive selected (1)" }).click();
  await expect(row("first-finished")).toHaveCount(0);
  await runs.getByRole("searchbox", { name: "Search runs" }).fill("");
  await expect(row("second-finished")).toBeVisible();
  await expect(row("still-running")).toBeVisible();

  await runs.getByRole("searchbox", { name: "Search runs" }).fill("still-running");
  await runs.getByRole("button", { name: "Archive all finished (1)" }).click();
  await runs.getByRole("searchbox", { name: "Search runs" }).fill("");
  await expect(row("second-finished")).toHaveCount(0);
  await expect(row("still-running")).toBeVisible();

  await runs.getByRole("button", { name: "Archived", exact: true }).click();
  await expect(row("first-finished")).toBeVisible();
  await expect(row("second-finished")).toBeVisible();
  await runs.getByRole("checkbox", { name: /first-finished/ }).check();
  await runs.getByRole("button", { name: "Restore selected (1)" }).click();
  await expect(row("first-finished")).toHaveCount(0);
  await expect(row("second-finished")).toBeVisible();
  await runs.getByRole("button", { name: "Back to runs", exact: true }).click();
  await expect(row("first-finished")).toBeVisible();
  await expect(row("still-running")).toBeVisible();
});

test("run controls stay available above the conversation and can request a pause", async ({ scenario, page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const running = scenario.record("controlled-run", "running");
  running.stages = [{ name: "implement", role: "backend", status: "running", attempts: [] }];
  scenario.save(running);
  scenario.snapshot([running.id]);
  const actions: string[] = [];
  await page.route("**/api/runs/controlled-run/control", async (route) => {
    const action = route.request().postDataJSON().action;
    actions.push(action);
    scenario.emit({ type: "pause-request", runId: running.id, requested: action === "pause-after-step" });
    await route.fulfill({ json: { ok: true } });
  });
  await scenario.open(running.id);
  const controls = page.getByRole("region", { name: "Run controls" });
  await expect(controls.getByText("shipyard/controlled-run")).toBeVisible();
  await expect(controls.getByText("Implement", { exact: true })).toBeVisible();
  await expect(controls.getByRole("button", { name: "Stop run" })).toBeVisible();
  await expect(controls.getByRole("button", { name: "Steer run" })).toBeVisible();
  await expect(controls.getByRole("button", { name: "Activity" })).toBeVisible();
  await controls.getByRole("button", { name: "Pause after this step" }).click();
  await expect(controls.getByRole("button", { name: "Cancel pause" })).toBeVisible();
  await expect(controls.getByText("Pause requested", { exact: false })).toBeVisible();
  await controls.getByRole("button", { name: "Cancel pause" }).click();
  await expect(controls.getByRole("button", { name: "Pause after this step" })).toBeVisible();
  await controls.getByRole("button", { name: "Activity" }).click();
  await expect(page.getByText("Run activity", { exact: true })).toBeFocused();
  await controls.getByRole("button", { name: "Stop run" }).click();
  const runAction = page.getByRole("region", { name: "Run action" });
  await expect(runAction.getByRole("button", { name: "Confirm stop" })).toBeVisible();
  await runAction.getByRole("button", { name: "Dismiss" }).click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Stop this run");
  await composer.press("Enter");
  await expect(runAction.getByRole("button", { name: "Confirm stop" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(actions).toEqual(["pause-after-step", "cancel-pause"]);
});

test("workflow changes lead to GitHub checks and keep local results in their own view", async ({ scenario, page }) => {
  const run = scenario.record("workflow-run", "passed");
  scenario.save(run);
  await page.route(`**/api/runs/${run.id}/result`, (route) => route.fulfill({ json: {
    canPreview: true,
    publish: { pushed: true, pullRequestUrl: "https://github.com/example/sample/pull/3" },
    handoff: { head, fileCount: 1, uncommittedCount: 0, files: [{ path: ".github/workflows/ci.yml", status: "M" }] },
  } }));
  await scenario.open(run.id);
  const { update, inbox } = openRunControls(page);
  const controls = page.getByRole("region", { name: "Run controls" });
  await expect(update.getByRole("link", { name: "Open GitHub checks" })).toHaveAttribute("href", "https://github.com/example/sample/pull/3/checks");
  await expect(inbox.locator("#inbox-toggle-count")).toBeHidden();
  await controls.getByRole("button", { name: "Changes", exact: true }).click();
  await expect(page.getByRole("heading", { name: "What changed" })).toBeFocused();
  await expect(page.getByText("M .github/workflows/ci.yml", { exact: true })).toBeVisible();
  await controls.getByRole("button", { name: "Checks", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Project checks" })).toBeFocused();
  await expect(page.getByText("These checks were recorded locally during the run.")).toBeVisible();
  await inbox.click();
  await page.getByRole("button", { name: "Mark all read" }).click();
  await expect(page.getByRole("region", { name: "Run results" })).toBeHidden();
});

test("previous checks are not shown as verification of the current workflow commit", async ({ scenario, page }) => {
  const run = scenario.record("unpushed-workflow", "passed");
  run.verification = { head, checks: [{ ...gate, code: 0 }], editsDigest: "previous-edits" };
  scenario.save(run);
  await page.route(`**/api/runs/${run.id}/result`, (route) => route.fulfill({ json: {
    publish: { pushed: false, pullRequestUrl: "https://github.com/example/sample/pull/3" },
    handoff: { head, fileCount: 1, uncommittedCount: 0, files: [{ path: ".github/workflows/ci.yml", status: "M" }] },
  } }));
  await scenario.open(run.id);
  const { update } = openRunControls(page);
  await expect(update.getByRole("button", { name: "Push branch" })).toBeVisible();
  await expect(update).toContainText("No checks recorded.");
  await page.getByRole("region", { name: "Run controls" }).getByRole("button", { name: "Checks", exact: true }).click();
  await expect(page.getByText("No automated checks were recorded.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open GitHub checks" })).toHaveCount(0);
});

test("a quiet mobile run explains waiting, without turning an unread result into an approval", async ({ scenario, page }) => {
  test.skip(process.env.SHIPYARD_RECORD_DEMO === "1", "The recording follows the feature workflow.");
  await page.setViewportSize({ width: 390, height: 844 });
  const running = scenario.record("quiet-run", "running");
  const earlier = scenario.record("earlier-run", "passed");
  scenario.save(running);
  scenario.save(earlier);
  scenario.snapshot([running.id]);
  const submissions = actionRequests(page);
  await scenario.open(running.id);
  const { update, composer, inbox } = openRunControls(page);
  await expect(update.getByRole("heading", { name: "Run in progress", exact: true })).toBeVisible();
  await expect(update).toContainText("Shipyard will ask here if the crew needs your input.");
  await expect(composer).toBeEnabled();
  await expect(inbox).toHaveAttribute("title", /^1 completed run updates?$/);
  await composer.fill("Keep this draft while the run works.");
  await inbox.click();
  const drawer = page.getByRole("complementary", { name: "Inbox" });
  await expect(drawer.getByRole("region", { name: "Run results" })).toContainText("earlier-run");
  await expect(drawer.getByRole("button", { name: /Review in chat|Approve/ })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Close", exact: true }).click();

  const item: InboxItem = {
    id: "quiet-run-question", runId: running.id, stage: "implement", role: "backend", kind: "question", createdAt: oldTime,
    questions: [{ question: "Which accent color should the design use?", header: "Palette", multiSelect: false,
      options: [{ label: "Blue", description: "Use blue" }, { label: "Violet", description: "Use violet" }] }],
  };
  scenario.snapshot([running.id], [item]);
  scenario.emit({ type: "inbox", item });
  const decision = page.getByRole("region", { name: "Run controls" }).getByRole("button", { name: "Answer question" });
  await expect(update).toBeHidden();
  await decision.click();
  await expect(page.getByRole("log", { name: "Conversation" }).getByRole("region", { name: "Run decisions" }))
    .toContainText("Which accent color should the design use?");
  await expect(inbox).toHaveAttribute("title", /^1 waiting for your input.*1 completed run updates?$/);
  await expect(composer).toHaveValue("Keep this draft while the run works.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(submissions).toEqual([]);
});

test("a failed check points to saved edits and keeps raw output behind technical details", async ({ scenario, page }) => {
  test.skip(process.env.SHIPYARD_RECORD_DEMO === "1", "The recording follows the feature workflow.");
  const failed = scenario.record("failed-check", "failed");
  failed.stages = [{
    name: "implement", role: "backend", status: "failed",
    attempts: [{ attempt: 1, agentOk: true, costUsd: 0, turns: 1, durationMs: 1000, summary: "An edited version is saved.",
      gates: [gate], passed: false }],
  }];
  scenario.save(failed);
  await page.route(`**/api/runs/${failed.id}/result`, (route) => route.fulfill({
    json: { handoff: { uncommittedCount: 1, uncommittedFiles: ["index.html"] }, recheckStage: "implement" },
  }));
  const submissions = actionRequests(page);
  await scenario.open(failed.id);
  const { update, side, composer } = openRunControls(page);
  await expect(update.getByRole("heading", { name: "Run needs attention", exact: true })).toBeVisible();
  await expect(update).toContainText("1 file with saved edits.");
  await expect(update).toContainText("The saved edits still need to be checked.");
  await expect(update).toContainText("Run the checks again on the saved edits.");
  await composer.fill("What do I do now?");
  await composer.press("Enter");
  await expect(page.getByRole("log", { name: "Conversation" })
    .getByText("Run needs attention. Run the checks again on the saved edits.", { exact: true })).toBeVisible();
  expect(submissions).toEqual([]);
  await side.getByRole("button", { name: "Run details", exact: true }).click();
  const details = side.getByRole("region", { name: "Run details" });
  await expect(details).toContainText("Run the checks again on the saved edits.");
  const technical = details.locator("details").filter({ has: page.getByText("Technical details", { exact: true }) }).first();
  await expect(technical).toHaveJSProperty("open", false);
  await expect(details.getByText("Run handoff", { exact: true })).toBeHidden();
  await technical.getByText("Technical details", { exact: true }).click();
  await expect(details.getByText("Run handoff", { exact: true })).toBeVisible();
  const output = details.getByText("View failed check output", { exact: true });
  await output.click();
  await expect(details.getByText(/at internalSnippet/).first()).toBeVisible();
  expect(submissions).toEqual([]);
  await update.getByRole("button", { name: "Check saved edits", exact: true }).click();
  await expect(page.getByRole("region", { name: "Run action" }).getByRole("button", { name: "Check saved edits", exact: true })).toBeVisible();
  expect(submissions).toEqual([]);
});

test("a stopped run shows resume as the next step without starting it", async ({ scenario, page }) => {
  test.skip(process.env.SHIPYARD_RECORD_DEMO === "1", "The recording follows the feature workflow.");
  const stopped = scenario.record("stopped-run", "stopped");
  scenario.save(stopped);
  await page.route(`**/api/runs/${stopped.id}/result`, (route) => route.fulfill({
    json: { handoff: { uncommittedCount: 2, uncommittedFiles: ["index.html", "styles.css"] } },
  }));
  const resumed = scenario.record(stopped.id, "running");
  await page.route(`**/api/runs/${stopped.id}/resume`, async (route) => {
    await route.fulfill({ json: { resumed: true } });
    scenario.snapshot([resumed.id]);
    scenario.save(resumed);
    scenario.emit({ type: "active", runIds: [resumed.id] });
  });
  const submissions = actionRequests(page);
  await scenario.open(stopped.id);
  const { update, side, composer } = openRunControls(page);
  await expect(update.getByRole("heading", { name: "Run stopped", exact: true })).toBeVisible();
  await expect(update).toContainText("2 files with saved edits.");
  await expect(update).toContainText("Continue from the saved worktree.");
  await side.getByRole("button", { name: "Run details", exact: true }).click();
  await expect(side.getByRole("region", { name: "Run details" })).toContainText("Continue from the saved worktree.");
  await expect(composer).toBeEnabled();
  await update.getByRole("button", { name: "Resume run", exact: true }).click();
  const resume = page.getByRole("region", { name: "Run action" }).getByRole("button", { name: "Resume run", exact: true });
  await expect(resume).toBeVisible();
  expect(submissions).toEqual([]);
  await resume.click();
  await expect(update.getByRole("heading", { name: "Run in progress", exact: true })).toBeVisible();
  expect(submissions).toEqual([`/api/runs/${stopped.id}/resume`]);
});

test("a timed-out Docker check explains the failure and still offers to check saved edits", async ({ scenario, page }) => {
  const failed = scenario.record("docker-timeout", "failed");
  failed.stages = [{ name: "implement", role: "backend", status: "failed", attempts: [{
    attempt: 1, agentOk: true, costUsd: 0, turns: 1, durationMs: 1200, summary: "Saved the changes.",
    gates: [{ ...gate, runner: "docker", code: 124, timedOut: true }], passed: false,
  }] }];
  scenario.save(failed);
  await page.route(`**/api/runs/${failed.id}/result`, (route) => route.fulfill({
    json: { handoff: { uncommittedCount: 1 }, recheckStage: "implement", savedEditsCheck: "unchecked" },
  }));
  await scenario.open(failed.id);
  const { update } = openRunControls(page);
  await expect(update).toContainText("The previous Docker check timed out.");
  await expect(update.getByRole("button", { name: "Check saved edits", exact: true })).toBeEnabled();
  await expect(update).not.toContainText("internalSnippet");
});

test("a saved pause is visible in the run list and can be resumed", async ({ scenario, page }) => {
  const run = scenario.record("paused-run", "stopped");
  run.pausedAfter = "implement";
  scenario.save(run);
  await page.route(`**/api/runs/${run.id}/result`, (route) => route.fulfill({ json: { handoff: { uncommittedCount: 0 } } }));
  await scenario.open(run.id);
  const { update, side } = openRunControls(page);
  await expect(page.getByRole("complementary", { name: "Runs" }).getByTitle("Paused", { exact: true })).toBeVisible();
  await expect(side.getByText("Paused", { exact: true })).toBeVisible();
  await expect(update.getByRole("heading", { name: "Run paused" })).toBeVisible();
  await expect(update).toContainText("Paused after Implement");
  await update.getByRole("button", { name: "Resume run" }).click();
  await expect(page.getByRole("region", { name: "Run action" })).toContainText("Continue after Implement using its saved result.");
});

test("an unresolved code review shows its finding and offers a correction", async ({ scenario, page }) => {
  const run = scenario.record("missing-application-index", "failed");
  const issue = "The Applied page query requires a composite Firestore index.";
  run.crew = ["review"];
  run.stages = [{
    name: "review-recheck", role: "reviewer", status: "failed", attempts: [{
      attempt: 1, agentOk: true, costUsd: 0, durationMs: 1000, turns: 1,
      summary: issue, gates: [], passed: false, output: {
        verdict: "request_changes", summary: issue,
        findings: [{ severity: "blocker", file: "firestore.indexes.json", line: 2, issue }],
      },
    }],
  }];
  scenario.save(run);
  await page.route(`**/api/runs/${run.id}/result`, (route) => route.fulfill({
    json: { canGiveFeedback: true, handoff: { fileCount: 1, uncommittedCount: 0, files: [] } },
  }));
  await scenario.open(run.id);
  const { update, side } = openRunControls(page);
  await expect(update.getByRole("heading", { name: "Code review needs attention" })).toBeVisible();
  await expect(update).toContainText(issue);
  await expect(update.getByRole("button", { name: "Preview GitHub draft" })).toHaveCount(0);
  await update.getByRole("button", { name: "Review findings", exact: true }).click();
  await expect(side.getByRole("region", { name: "Run details" })).toBeVisible();
  await update.getByRole("button", { name: "Fix review findings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Review revision", exact: true })).toBeVisible();
  await expect(page.locator("#chat-revision")).toContainText(issue);
});

test("a failed result load offers a retry without leaving the run or submitting the draft", async ({ scenario, page }) => {
  const run = scenario.record("retry-result", "passed");
  scenario.save(run);
  let available = false;
  await page.route(`**/api/runs/${run.id}/result`, (route) => available
    ? route.fulfill({ json: { handoff: { files: [{ status: "M", path: "app.js" }], fileCount: 1, uncommittedCount: 0 }, canGiveFeedback: true } })
    : route.fulfill({ status: 503, json: { error: "Result temporarily unavailable" } }));
  const submissions = actionRequests(page);
  await scenario.open(run.id);
  const { update, composer } = openRunControls(page);
  await composer.fill("Keep this draft");
  const retry = update.getByRole("button", { name: "Retry loading result", exact: true });
  await expect(retry).toBeVisible();

  available = true;
  await retry.click();
  await expect(update.getByRole("button", { name: "View changes", exact: true })).toBeVisible();
  await expect(composer).toHaveValue("Keep this draft");
  expect(submissions).toEqual([]);
});

test("an explicit request to run locally starts the selected preview and offers its link", async ({ scenario, page }) => {
  const run = scenario.record("local-preview-command", "passed");
  scenario.save(run);
  await page.route(`**/api/runs/${run.id}/result`, (route) => route.fulfill({ json: {
    canPreview: true, canRunLocally: true, handoff: { fileCount: 1, uncommittedCount: 0 },
  } }));
  const previewUrl = "http://127.0.0.1:51234/";
  await page.route(`**/api/runs/${run.id}/preview`, (route) => route.fulfill({ json: { url: previewUrl } }));
  const submissions = actionRequests(page);
  await scenario.open(run.id);
  const { update, composer } = openRunControls(page);
  await expect(update.getByRole("button", { name: "Preview the changes" })).toBeVisible();
  const prompt = "córrelo local";
  await composer.fill(prompt);
  await composer.press("Enter");
  const action = page.getByRole("region", { name: "Run action" });
  await expect(action.getByRole("link", { name: "Open local preview" })).toHaveAttribute("href", previewUrl);
  await expect(page.getByRole("log", { name: "Conversation" }).getByText(prompt, { exact: true })).toBeVisible();
  expect(submissions).toEqual([`/api/runs/${run.id}/preview`]);
});

test("an unchanged run explains no-op completion without urging the user to preview", async ({ scenario, page }) => {
  test.skip(process.env.SHIPYARD_RECORD_DEMO === "1", "The recording follows the feature workflow.");
  const unchanged = scenario.record("unchanged-run", "passed");
  unchanged.kind = "deps";
  scenario.save(unchanged);
  await page.route(`**/api/runs/${unchanged.id}/result`, (route) => route.fulfill({
    json: { canPreview: true, handoff: { fileCount: 0, uncommittedCount: 0, files: [] } },
  }));
  const submissions = actionRequests(page);
  await scenario.open(unchanged.id);
  const { update, side } = openRunControls(page);
  await expect(update.getByRole("heading", { name: "Run complete", exact: true })).toBeVisible();
  await expect(update).toContainText("0 files changed.");
  await expect(update).toContainText("No checks recorded.");
  await expect(update).toContainText("Tell Shipyard what you’d like to change.");
  await expect(update.getByRole("button", { name: /Preview/ })).toHaveCount(0);
  await expect(side.getByRole("region", { name: "Run details" })).toBeHidden();
  expect(submissions).toEqual([]);
});
