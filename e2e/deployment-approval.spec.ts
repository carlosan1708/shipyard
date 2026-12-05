import { mkdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { parseConfig } from "../src/config.ts";
import { loadRoles } from "../src/roles.ts";
import type { DeploymentRecord, RunRecord } from "../src/store.ts";
import { DemoRunner } from "../src/ui/demo.ts";
import { RunManager } from "../src/ui/manager.ts";
import { startUiServer } from "../src/ui/server.ts";

const head = "0123456789abcdef0123456789abcdef01234567";
const token = "test-only-reviewed-commit";
const repository = "https://github.com/example/portfolio";
const pullRequest = `${repository}/pull/42`;
const common = { phase: "approval", sourceRunId: "source-run", pullRequest } as const;
const scenarios: { name: string; deployment: DeploymentRecord; destination: string; identity: string }[] = [
  {
    name: "Firebase Hosting",
    deployment: { ...common, provider: "firebase", review: {
      token, repository, pullRequest, head, branch: "main", project: "demo-project", site: "demo-site",
      url: "https://demo-site.web.app", account: "deploy@example.test", checks: ["npm test"],
    } },
    destination: "demo-site",
    identity: "deploy@example.test",
  },
  {
    name: "AWS",
    deployment: { ...common, provider: "aws", workflowReview: {
      provider: "aws", token, repository, head, branch: "main", workflow: "deploy.yml",
      workflowId: 42, environment: "test-production",
    } },
    destination: "test-production",
    identity: "deploy.yml",
  },
];

test("guides a local commit toward deployment without starting another revision", async ({ page }, info) => {
  test.skip(process.env.SHIPYARD_RECORD_DEMO === "1", "The recording follows the feature workflow.");
  const workspace = info.outputPath("workspace");
  await mkdir(workspace, { recursive: true });
  const config = parseConfig({ runsDir: "runs", worktreeRoot: "worktrees" }, workspace);
  const manager = new RunManager({ config, roles: loadRoles(), runner: new DemoRunner() });
  const finishedAt = new Date().toISOString();
  const run: RunRecord = {
    id: "local-publication-fixture", kind: "feature", target: "demo-portfolio", request: "Update the portfolio",
    tags: [], status: "passed", createdAt: finishedAt, finishedAt, repo: workspace, worktree: workspace,
    branch: "shipyard/portfolio-update", baseSha: "f".repeat(40), stages: [],
    totals: { costUsd: 0, durationMs: 0, turns: 0, attempts: 0, reviewWaitMs: 0 },
  };
  manager.store.save(run);
  const server = await startUiServer({ manager, config, demo: true });
  try {
    const destination = "origin:github.com/example/portfolio";
    const runPath = `/api/runs/${run.id}`;
    const requests: { path: string; body: unknown }[] = [];
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === `${runPath}/result`) return route.fulfill({ json: {
        canPreview: true, handoff: { fileCount: 1, uncommittedCount: 0 },
        publish: { head, destination, canDraftPullRequest: true, pushed: false },
      } });
      if (request.method() !== "POST" || path === `${runPath}/summary`) return route.continue();
      const body = request.postDataJSON();
      requests.push({ path, body });
      if (path === `${runPath}/draft-pull-request` && body?.action === "review") return route.fulfill({ json: { review: {
        token, repository, head, branch: run.branch, base: { branch: "main", head: run.baseSha },
        description: "Update the portfolio", descriptionMaxLength: 32_000,
      } } });
      return route.fulfill({ status: 409, json: { error: "Unexpected request in publishing review test" } });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(server.url);
    await page.getByRole("complementary", { name: "Runs" }).getByRole("button", { name: /Update the portfolio/ }).click();
    const conversation = page.getByRole("log", { name: "Conversation" });
    const composer = page.getByRole("textbox", { name: "Message" });
    await expect(conversation.getByRole("button", { name: "Preview the changes" })).toBeVisible();
    await composer.fill("commit changes and redeploy it");
    await composer.press("Enter");
    const reply = conversation.getByRole("article").filter({ hasText: "The commit is saved locally." });
    const reviewAction = reply.getByRole("button", { name: "Review draft pull request", exact: true });
    await expect(reviewAction).toBeInViewport();
    await expect(reply).toContainText("then merge it on GitHub");
    await expect(conversation.getByRole("button", { name: /^Start revision$/i })).toHaveCount(0);
    expect(requests).toEqual([]);

    await reviewAction.click();
    const review = page.getByRole("dialog", { name: "Create draft pull request" });
    await expect(review.getByText("example/portfolio", { exact: true })).toBeVisible();
    await expect(review.getByText(run.branch, { exact: true })).toBeVisible();
    await expect(review.getByRole("button", { name: "Approve and create draft PR" })).toBeEnabled();
    await review.getByRole("button", { name: "Cancel" }).click();
    await expect(review).toBeHidden();
    expect(requests).toEqual([{ path: `${runPath}/draft-pull-request`, body: { action: "review", head, destination, reopen: false } }]);
  } finally {
    await Promise.all([manager.shutdown(), server.close()]);
  }
});

test("a main-branch request in a new chat offers a commit-bound deployment review", async ({ page }, info) => {
  const workspace = info.outputPath("workspace");
  await mkdir(workspace, { recursive: true });
  const config = parseConfig({ runsDir: "runs", targets: { sample: { path: workspace, test: "npm test" } } }, workspace);
  const manager = new RunManager({ config, roles: loadRoles(), runner: new DemoRunner() });
  const server = await startUiServer({ manager, config, demo: true });
  const source = { target: "sample", repository, branch: "main", head };
  const review = { provider: "cloud-run", workflow: "deploy.yml", workflowId: 42, environment: "production", repository, head, branch: "main", token } as const;
  const run: RunRecord = {
    id: "main-deployment", kind: "deployment", target: source.target, request: "Deploy sample to Cloud Run", tags: [], status: "running",
    createdAt: new Date().toISOString(), repo: workspace, worktree: "", branch: source.branch, baseSha: source.head, stages: [],
    totals: { costUsd: null, durationMs: 0, turns: 0, attempts: 0, reviewWaitMs: 0 },
    deployment: { provider: "cloud-run", branchSource: source, phase: "approval", workflowReview: review },
  };
  const calls: unknown[] = [];
  try {
    await page.route("**/api/chat", (route) => route.fulfill({ json: {
      text: `Revisa el despliegue.\n\n${source.target} · main · ${head.slice(0, 12)}`, options: [],
      runAnswer: { branchDeployment: { source, providers: ["cloud-run"], spanish: true } },
    } }));
    await page.route("**/api/deployments/branch", (route) => {
      calls.push(route.request().postDataJSON());
      manager.store.save(run);
      return route.fulfill({ status: 202, json: { run } });
    });
    await page.route(`**/api/runs/${run.id}/deployment`, (route) => {
      calls.push(route.request().postDataJSON());
      return route.fulfill({ json: { run: { ...run, deployment: { ...run.deployment, phase: "publishing",
        workflowRun: { id: 101, status: "queued", url: `${repository}/actions/runs/101` },
      } } } });
    });
    await page.goto(server.url);
    const composer = page.getByRole("textbox", { name: "Message" });
    const conversation = page.getByRole("log", { name: "Conversation" });
    await composer.fill("despliega main en Cloud Run");
    await composer.press("Enter");
    const startReview = conversation.getByRole("button", { name: "Revisar despliegue a Cloud Run", exact: true });
    await expect(startReview).toBeVisible();
    expect(calls).toEqual([]);
    await startReview.click();
    const approval = conversation.getByRole("article", { name: "Deployment approval" });
    await expect(approval.getByTitle(head)).toHaveText(head.slice(0, 12));
    await expect(approval).toContainText("production");
    expect(calls).toEqual([{ source, provider: "cloud-run" }]);
    await approval.getByRole("button", { name: "Approve and deploy", exact: true }).click();
    await expect(approval).toBeHidden();
    const update = conversation.getByRole("region", { name: "Run update" });
    await expect(update.getByRole("heading", { name: "Deployment queued" })).toBeVisible();
    await expect(update.getByRole("link", { name: "View GitHub Actions progress" })).toHaveAttribute("href", `${repository}/actions/runs/101`);
    expect(calls).toEqual([{ source, provider: "cloud-run" }, { action: "deploy", token, confirm: true }]);
  } finally {
    await Promise.all([manager.shutdown(), server.close()]);
  }
});

test("the Firebase button reviews QA before offering production for the same commit", async ({ page }, info) => {
  const workspace = info.outputPath("workspace");
  await mkdir(workspace, { recursive: true });
  const production = { workflow: "deploy-firebase.yml", environment: "firebase-production", project: "sample-firebase-prod" };
  const qa = { environment: "firebase-qa", project: "sample-firebase-qa" };
  const config = parseConfig({ runsDir: "runs", targets: { sample: { path: ".", test: "npm test",
    deployments: { firebase: { workflow: production.workflow, qa, production } },
  } } }, workspace);
  const manager = new RunManager({ config, roles: loadRoles(), runner: new DemoRunner() });
  const server = await startUiServer({ manager, config });
  const source = { repository, branch: "main", head, target: "sample" };
  const review = { ...source, ...qa, provider: "firebase-workflow", workflow: production.workflow, workflowId: 42, token } as const;
  const run: RunRecord = {
    id: "firebase-promotion", kind: "deployment", target: "sample", request: "Deploy sample to Firebase", tags: [], status: "running",
    createdAt: new Date().toISOString(), repo: workspace, worktree: "", branch: "main", baseSha: head, stages: [],
    totals: { costUsd: null, durationMs: 0, turns: 0, attempts: 0, reviewWaitMs: 0 },
    deployment: { provider: "firebase-workflow", phase: "approval", workflowReview: review, firebasePromotion: { production } },
  };
  const approvals: unknown[] = [];
  const productionToken = "review-of-production";
  try {
    await page.route("**/api/chat", (route) => route.fulfill({ json: { text: "Review Firebase", options: [],
      runAnswer: { branchDeployment: { source, providers: ["firebase-workflow"], spanish: false } },
    } }));
    await page.route("**/api/deployments/branch", (route) => {
      expect(route.request().postDataJSON()).toEqual({ source, provider: "firebase-workflow" });
      manager.store.save(run);
      return route.fulfill({ status: 202, json: { run } });
    });
    await page.route(`**/api/runs/${run.id}/deployment`, (route) => {
      approvals.push(route.request().postDataJSON());
      const deployment = manager.store.get(run.id)!.deployment!;
      const next: RunRecord = { ...run, deployment: { ...deployment, phase: "publishing", dispatchStarted: true, workflowRun: {
        id: 100 + approvals.length, url: `${repository}/actions/runs/${100 + approvals.length}`, status: "queued",
      } } };
      manager.store.save(next);
      return route.fulfill({ json: { run: next } });
    });
    await page.goto(server.url);
    await page.getByLabel("Repository", { exact: true }).selectOption("sample");
    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill("Keep this draft");
    await page.getByRole("button", { name: "Deploy Firebase", exact: true }).click();
    const approval = page.getByRole("article", { name: "Deployment approval" });
    await expect(approval).toContainText(qa.project);
    await expect(approval.getByTitle(head)).toBeVisible();
    await expect(composer).toHaveValue("Keep this draft");
    await expect(approval.getByRole("button", { name: "Approve production deployment" })).toHaveCount(0);
    await approval.getByRole("button", { name: "Approve QA deployment" }).click();
    await expect(page.getByRole("heading", { name: "Firebase QA queued" })).toBeVisible();
    await expect(approval).toBeHidden();
    expect(approvals).toEqual([{ action: "deploy", token, confirm: true }]);

    manager.store.save({ ...run, deployment: { ...run.deployment!, workflowReview: { ...review, ...production, token: productionToken },
      firebasePromotion: { production, qaRun: { id: 101, url: `${repository}/actions/runs/101`, status: "completed", conclusion: "success" } },
    } });
    await expect(approval.getByTitle(head)).toBeVisible();
    await expect(approval).toContainText(production.project);
    await expect(approval.getByRole("link", { name: "View verified QA run" })).toHaveAttribute("href", `${repository}/actions/runs/101`);
    await approval.getByRole("button", { name: "Approve production deployment" }).click();
    await expect(page.getByRole("heading", { name: "Firebase production queued" })).toBeVisible();
    expect(approvals.at(-1)).toEqual({ action: "deploy", token: productionToken, confirm: true });
  } finally {
    await Promise.all([manager.shutdown(), server.close()]);
  }
});

for (const { name, deployment, destination, identity } of scenarios) {
  test(`reviews ${name} deployment in chat before sending the bound approval`, async ({ page }, info) => {
    test.skip(process.env.SHIPYARD_RECORD_DEMO === "1", "The recording follows the feature workflow.");
    const workspace = info.outputPath("workspace");
    await mkdir(workspace, { recursive: true });
    const config = parseConfig({ runsDir: "runs", worktreeRoot: "worktrees" }, workspace);
    const manager = new RunManager({ config, roles: loadRoles(), runner: new DemoRunner() });
    const run: RunRecord = {
      id: "deployment-approval-fixture", kind: "deployment", target: "demo-portfolio", request: `Deploy demo portfolio to ${name}`,
      deployment, tags: [], status: "running", createdAt: new Date().toISOString(), repo: workspace, worktree: workspace,
      branch: "main", baseSha: head, stages: [], totals: { costUsd: 0, durationMs: 0, turns: 0, attempts: 0, reviewWaitMs: 0 },
    };
    manager.store.save(run);
    const server = await startUiServer({ manager, config, demo: true });
    try {
      const submissions: unknown[] = [];
      await page.route(`**/api/runs/${run.id}/deployment`, async (route) => {
        submissions.push(route.request().postDataJSON());
        await route.fulfill({ json: { run: { ...run, deployment: { ...deployment, phase: "publishing" } } } });
      });
      await page.goto(server.url);
      await page.getByRole("button", { name: "Inbox", exact: true }).click();
      const inbox = page.getByRole("complementary", { name: "Inbox" });
      await expect(inbox.getByText(destination, { exact: true })).toBeVisible();
      await expect(inbox.getByRole("button", { name: "Approve and deploy" })).toHaveCount(0);
      await inbox.getByRole("button", { name: "Review deployment in chat" }).click();
      const conversation = page.getByRole("log", { name: "Conversation" });
      const approval = conversation.getByRole("article", { name: "Deployment approval" });
      await expect(approval).toBeFocused();
      await expect(inbox).toBeHidden();
      await expect(approval.getByText(name, { exact: true })).toBeVisible();
      await expect(approval.getByText(destination, { exact: true })).toBeVisible();
      await expect(approval.getByText(identity, { exact: true })).toBeVisible();
      await expect(approval.getByTitle(head)).toHaveText(head.slice(0, 12));
      await expect(page.getByRole("textbox", { name: "Message" })).toBeEnabled();
      await page.getByRole("button", { name: "Run details", exact: true }).click();
      await expect(page.getByRole("button", { name: "Approve and deploy", exact: true })).toHaveCount(1);
      expect(submissions).toEqual([]);
      await approval.getByRole("button", { name: "Approve and deploy", exact: true }).click();
      await expect(approval).toBeHidden();
      expect(submissions).toEqual([{ action: "deploy", token, confirm: true }]);
    } finally {
      await Promise.all([manager.shutdown(), server.close()]);
    }
  });
}
