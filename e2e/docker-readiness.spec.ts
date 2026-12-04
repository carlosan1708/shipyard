import { expect, test, type Page } from "@playwright/test";
import { parseConfig } from "../src/config.ts";
import type { DockerCommand } from "../src/docker-check.ts";
import { loadRoles } from "../src/roles.ts";
import { DemoRunner } from "../src/ui/demo.ts";
import { RunManager } from "../src/ui/manager.ts";
import { startUiServer } from "../src/ui/server.ts";

async function openDashboard(page: Page, root: string, dockerCommand: DockerCommand, needsDocker = true) {
  const config = parseConfig({
    runsDir: "runs", worktreeRoot: "worktrees",
    targets: { example: { path: root, test: "npm test", ...(needsDocker ? { checksDocker: { image: "node:22" } } : {}) } },
  }, root);
  const manager = new RunManager({ config, roles: loadRoles(), runner: new DemoRunner() });
  const server = await startUiServer({ manager, config, demo: true, dockerCommand });
  try {
    await page.goto(server.url);
  } catch (error) {
    await Promise.all([manager.shutdown(), server.close()]);
    throw error;
  }
  return () => Promise.all([manager.shutdown(), server.close()]);
}

test("the dashboard offers to start Docker and waits for Linux containers", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const commands: string[][] = [];
  let starting = false;
  let postStartChecks = 0;
  const stop = await openDashboard(page, info.outputPath("workspace"), async (args) => {
    commands.push(args);
    if (args[1] === "start") starting = true;
    if (args[0] === "desktop") return { code: 0, output: "", timedOut: false };
    if (starting && ++postStartChecks > 1) return { code: 0, output: "linux\n", timedOut: false };
    return { code: 1, output: "Cannot connect to the Docker daemon", timedOut: false };
  });
  try {
    const setup = page.getByRole("region", { name: "Docker setup" });
    await expect(setup).toContainText("Start Docker to run checks for example.");
    await expect(page.getByRole("textbox", { name: "Message" })).toBeEnabled();
    expect(commands.some((args) => args[1] === "start")).toBe(false);

    await setup.getByRole("button", { name: "Start Docker Desktop" }).click();
    await expect(setup).toContainText("Waiting for the Linux engine");
    await expect(setup).toBeHidden();
    await expect(page.getByText("Docker is ready for project checks.")).toBeVisible();
    expect(commands.filter((args) => args[1] === "start")).toEqual([["desktop", "start", "--detach"]]);
  } finally {
    await stop();
  }
});

test("a Windows engine asks the user to switch without restarting Docker", async ({ page }, info) => {
  let output = "windows\n";
  const stop = await openDashboard(page, info.outputPath("workspace"), async (args) => {
    expect(args).toEqual(["info", "--format", "{{.OSType}}"]);
    return { code: 0, output, timedOut: false };
  });
  try {
    const setup = page.getByRole("region", { name: "Docker setup" });
    await expect(setup).toContainText("Docker needs Linux containers");
    await expect(setup.getByRole("button", { name: "Start Docker Desktop" })).toBeHidden();
    output = "linux\n";
    await setup.getByRole("button", { name: "Check again" }).click();
    await expect(setup).toBeHidden();
  } finally {
    await stop();
  }
});

test("the dashboard skips Docker when no project requires it", async ({ page }, info) => {
  const response = page.waitForResponse((entry) => new URL(entry.url()).pathname === "/api/docker");
  const stop = await openDashboard(page, info.outputPath("workspace"), async () => {
    throw new Error("The dashboard should skip Docker");
  }, false);
  try {
    expect(await (await response).json()).toEqual({ state: "not-required", targets: [] });
    await expect(page.getByRole("region", { name: "Docker setup" })).toBeHidden();
  } finally {
    await stop();
  }
});

test("a failed Docker Desktop launch leaves a visible error and a manual recovery action", async ({ page }, info) => {
  const commands: string[][] = [];
  let linuxAvailable = false;
  const stop = await openDashboard(page, info.outputPath("workspace"), async (args) => {
    commands.push(args);
    if (args[1] === "start") return { code: 1, output: "Desktop startup unavailable", timedOut: false };
    if (args[1] === "version") return { code: 0, output: "Docker Desktop", timedOut: false };
    return linuxAvailable ? { code: 0, output: "linux", timedOut: false } : { code: 1, output: "offline", timedOut: false };
  });
  try {
    const setup = page.getByRole("region", { name: "Docker setup" });
    await setup.getByRole("button", { name: "Start Docker Desktop" }).click();
    await expect(setup).toContainText("Could not start Docker Desktop");
    await expect(setup.getByRole("button", { name: "Check again" })).toBeEnabled();
    await expect(page.getByRole("textbox", { name: "Message" })).toBeEnabled();

    linuxAvailable = true;
    await setup.getByRole("button", { name: "Check again" }).click();
    await expect(setup).toBeHidden();
    expect(commands.filter((args) => args[1] === "start")).toHaveLength(1);
  } finally { await stop(); }
});

test("a CLI-only installation can recheck Docker even without a Desktop launcher", async ({ page }, info) => {
  let available = false;
  const stop = await openDashboard(page, info.outputPath("workspace"), async (args) => {
    if (args[0] === "desktop") return { code: 1, output: "unknown command", timedOut: false };
    return available ? { code: 0, output: "linux", timedOut: false } : { code: 1, output: "offline", timedOut: false };
  });
  try {
    const setup = page.getByRole("region", { name: "Docker setup" });
    await expect(setup).toContainText("Docker is unavailable");
    await expect(setup.getByRole("button", { name: "Start Docker Desktop" })).toBeHidden();
    available = true;
    await setup.getByRole("button", { name: "Check again" }).click();
    await expect(setup).toBeHidden();
  } finally { await stop(); }
});
