import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import type { DockerChecks } from "./config.ts";
import type { ExecResult } from "./exec.ts";
import { checkCommand } from "./guards.ts";

const workspace = "/shipyard-workspace";
const diagnosticLimit = 96_000;
const gitFiles = promisify(execFile);
export const DOCKER_CHECK_ERROR = "Could not run the project check in Docker:";
const missingDocker = "Docker CLI was not found. Install and start Docker with Linux containers, then retry.";

export type DockerCommand = (args: string[], options: { timeoutMs: number; signal?: AbortSignal }) =>
  Promise<{ code: number; output: string; timedOut: boolean }>;

export interface DockerCheckObserver {
  container?: (name: string | undefined) => void;
  progress?: (phase: "snapshot" | "image" | "pull" | "setup" | "test" | "cleanup") => void;
}

const docker: DockerCommand = (args, { timeoutMs, signal }) => new Promise((resolve) => {
  const child = spawn("docker", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let timedOut = false;
  const capture = (data: Buffer | string) => { output = (output + data.toString()).slice(-diagnosticLimit); };
  child.stdout?.setEncoding("utf8").on("data", capture);
  child.stderr?.setEncoding("utf8").on("data", capture);
  child.on("error", (error: NodeJS.ErrnoException) => capture(error.code === "ENOENT" ?
    missingDocker : error.message));
  const stop = () => { child.kill("SIGKILL"); };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  child.on("close", (code) => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    resolve({ code: code ?? 1, output, timedOut });
  });
});

async function dockerEngine(signal?: AbortSignal, runDocker: DockerCommand = docker) {
  signal?.throwIfAborted();
  const result = await runDocker(["info", "--format", "{{.OSType}}"], { timeoutMs: 10_000, signal });
  signal?.throwIfAborted();
  const output = result.output.trim();
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const responded = result.code === 0 && !result.timedOut;
  const state = responded && lines.includes("linux") ? "ready" : responded && lines.includes("windows") ? "windows" :
    output === missingDocker ? "missing" : "unavailable";
  return { state, reason: result.timedOut ? "Docker did not respond." : output } as const;
}

export async function requireDockerChecks(signal?: AbortSignal): Promise<void> {
  const { state, reason } = await dockerEngine(signal);
  if (state !== "ready") throw new Error(`${DOCKER_CHECK_ERROR} Start Docker with Linux containers. ${reason}`.trim());
}

export async function dockerReadiness(runDocker: DockerCommand = docker) {
  const { state } = await dockerEngine(undefined, runDocker);
  if (state !== "unavailable") return { state, canStartDesktop: false };
  const desktop = await runDocker(["desktop", "version"], { timeoutMs: 4_000 });
  return { state, canStartDesktop: desktop.code === 0 && !desktop.timedOut };
}

export async function startDockerDesktop(runDocker: DockerCommand = docker): Promise<boolean> {
  const result = await runDocker(["desktop", "start", "--detach"], { timeoutMs: 12_000 });
  return result.code === 0 && !result.timedOut;
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

async function copyCheckout(cwd: string, destination: string, check: () => void, signal?: AbortSignal) {
  const root = await realpath(cwd);
  const { stdout } = await gitFiles("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, maxBuffer: 32 * 1024 * 1024, signal,
  });
  for (const path of new Set(stdout.split("\0").filter(Boolean))) {
    check();
    const source = join(root, path);
    if (!inside(root, source) || path.split("/").some((part) => part.toLowerCase() === ".git")) {
      throw new Error(`Invalid checkout path ${JSON.stringify(path)}`);
    }
    const entry = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      // Tracked files can be deleted or replaced in the current checkout.
      return undefined;
    });
    if (!entry) continue;
    if (!entry.isFile() || !inside(root, await realpath(source))) {
      throw new Error(`Docker checks require regular files inside the checkout. Review ${JSON.stringify(path)} for symlinks or submodules.`);
    }
    const output = join(destination, path);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(source, output);
  }
}

function bindMount(path: string): string {
  const field = `source=${path}`;
  return `type=bind,${/[,"]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field},target=${workspace}`;
}

export class DockerCleanupError extends Error {
  constructor(readonly container: string, reason: string) {
    super(`${DOCKER_CHECK_ERROR} Could not remove Docker container ${container}. ${reason}`.trim());
  }
}

export async function removeCheckContainer(name: string, runDocker: DockerCommand = docker): Promise<void> {
  if (!/^shipyard-check-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name)) {
    throw new Error(`${DOCKER_CHECK_ERROR} Invalid name for a saved test container.`);
  }
  const args = ["container", "rm", "--force", "--volumes", name];
  let reason = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await wait(200);
    try {
      const cleanup = await runDocker(args, { timeoutMs: 10_000 });
      if (!cleanup.timedOut && (cleanup.code === 0 || /No such container/i.test(cleanup.output))) return;
      reason = cleanup.timedOut ? "Docker did not respond in time." : cleanup.output.trim();
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  throw new DockerCleanupError(name, reason);
}

export async function dockerProjectCheck(command: string, cwd: string, options: DockerChecks, timeoutMs = 10 * 60_000,
  signal?: AbortSignal, runDocker: DockerCommand = docker, observer?: DockerCheckObserver): Promise<ExecResult> {
  const started = Date.now();
  let timedOut = false;
  const result = (code: number, output: string): ExecResult => ({ command, code, output, durationMs: Date.now() - started, timedOut });
  const remaining = () => timeoutMs - (Date.now() - started);
  const check = () => {
    signal?.throwIfAborted();
    if (remaining() <= 0) {
      timedOut = true;
      throw new Error("Docker project check timed out");
    }
  };
  const invoke = async (args: string[], { cancel = true, limit = timeoutMs } = {}) => {
    check();
    const response = await runDocker(args, { timeoutMs: Math.max(1, Math.min(remaining(), limit)), signal: cancel ? signal : undefined });
    if (response.timedOut) timedOut = true;
    signal?.throwIfAborted();
    if (timedOut) throw new Error(response.output || "Docker project check timed out");
    return response;
  };

  let temporary: string | undefined;
  try {
    check();
    for (const step of [options.install, command]) {
      if (!step) continue;
      const verdict = checkCommand(step, {});
      if (verdict.blocked) throw new Error(verdict.reason);
    }
    observer?.progress?.("snapshot");
    temporary = await mkdtemp(join(tmpdir(), "shipyard-docker-"));
    const snapshot = join(temporary, "checkout");
    await mkdir(snapshot);
    await copyCheckout(cwd, snapshot, check, signal);
    observer?.progress?.("image");
    const inspectImage = ["image", "inspect", "--format", "{{.Id}}", options.image];
    let image = await invoke(inspectImage);
    if (image.code !== 0 && /\bno such (?:image|object)\b/i.test(image.output)) {
      observer?.progress?.("pull");
      const pull = await invoke(["pull", options.image]);
      if (pull.code !== 0) throw new Error(`Could not load Linux Docker image ${options.image}. ${pull.output.trim()}`);
      image = await invoke(inspectImage);
    }
    if (image.code !== 0) throw new Error(`Could not inspect Docker image ${options.image}. ${image.output.trim()}`);
    const imageId = image.output.trim().split(/\r?\n/).find((line) => /^sha256:[\da-f]{64}$/.test(line));
    if (!imageId) throw new Error(`Docker did not return an image ID for ${options.image}.`);

    const run = async (script: string, network: "bridge" | "none") => {
      const name = `shipyard-check-${randomUUID()}`;
      const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
      observer?.progress?.(network === "bridge" ? "setup" : "test");
      observer?.container?.(name);
      try {
        // Let create report completion before removing by name, even if a stop arrives during creation.
        const create = await invoke(["container", "create", "--pull=never", "--name", name, "--network", network,
          "--init", "--user", user, "--cap-drop=ALL", "--security-opt=no-new-privileges", "--shm-size=256m",
          "--mount", bindMount(snapshot), "--workdir", workspace, "--env", "HOME=/tmp", "--env", "CI=1", "--env", "NO_COLOR=1",
          "--entrypoint", "/bin/sh", imageId, "-c", script], { cancel: false, limit: 15_000 });
        if (create.code !== 0) throw new Error(`Could not create the Docker check container. ${create.output.trim()}`);
        const execution = await invoke(["container", "start", "--attach", name]);
        const inspect = await invoke(["container", "inspect", "--format", "{{json .State}}", name]);
        if (inspect.code !== 0) throw new Error(inspect.output.trim() || "Could not read the Docker container exit status.");
        const state = JSON.parse(inspect.output) as { Status?: string; ExitCode?: number; Error?: string };
        if (state.Status !== "exited" || !Number.isInteger(state.ExitCode) || state.Error) {
          throw new Error(`Could not start the Docker check. ${state.Error || execution.output.trim()}`);
        }
        return { code: state.ExitCode!, output: execution.output };
      } finally {
        // Cleanup has its own deadline and still runs after the check is cancelled.
        observer?.progress?.("cleanup");
        await removeCheckContainer(name, runDocker);
        observer?.container?.(undefined);
      }
    };

    if (options.install) {
      const setup = await run(options.install, "bridge");
      if (setup.code !== 0) throw new Error(`Docker dependency setup failed (exit ${setup.code}). ${setup.output.trim()}`);
    }
    const output = await run(command, "none");
    return result(output.code, output.output);
  } catch (error) {
    if (error instanceof DockerCleanupError) throw error;
    if (signal?.aborted) return result(130, "Docker project check cancelled.");
    if (timedOut) return result(124, error instanceof Error ? error.message : "Docker project check timed out.");
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${DOCKER_CHECK_ERROR} ${reason}`);
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
}
