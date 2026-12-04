import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { dockerProjectCheck, removeCheckContainer, type DockerCommand } from "../src/docker-check.ts";

const image = "node:22-bookworm-slim";
const imageId = `sha256:${"a".repeat(64)}`;
const response = (code = 0, output = "", timedOut = false) => ({ code, output, timedOut });

function checkout(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "shipyard-docker-test-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: path, stdio: "pipe" });
  return path;
}

function flag(args: string[], name: string): string {
  const index = args.indexOf(name);
  assert.notEqual(index, -1, `Missing ${name}`);
  return args[index + 1]!;
}

test("Docker checks copy current tracked and untracked files and isolate dependency setup", async (t) => {
  const cwd = checkout(t);
  writeFileSync(join(cwd, ".gitignore"), ".env\n");
  writeFileSync(join(cwd, "tracked.js"), "original");
  writeFileSync(join(cwd, "deleted.js"), "removed later");
  execFileSync("git", ["add", "."], { cwd, stdio: "pipe" });
  writeFileSync(join(cwd, "tracked.js"), "current");
  rmSync(join(cwd, "deleted.js"));
  writeFileSync(join(cwd, "new test.js"), "uncommitted");
  writeFileSync(join(cwd, ".env"), "PRIVATE_VALUE=outside-container");

  const created: string[] = [];
  const removed: string[] = [];
  const networks: string[] = [];
  let snapshot: string | undefined;
  const docker: DockerCommand = async (args) => {
    if (args[0] === "image") return response(0, imageId);
    if (args[1] === "create") {
      const mount = /^type=bind,(?:"source=((?:[^"]|"")*)"|source=([^,]+)),target=\/shipyard-workspace$/.exec(flag(args, "--mount"));
      assert.ok(mount);
      const source = mount[1]?.replaceAll('""', '"') ?? mount[2]!;
      assert.equal(args.filter((arg) => arg === "--mount").length, 1);
      assert.deepEqual(args.flatMap((arg, index) => arg === "--env" ? [args[index + 1]] : []), ["HOME=/tmp", "CI=1", "NO_COLOR=1"]);
      assert.notEqual(source, cwd);
      assert.equal(readFileSync(join(source, "tracked.js"), "utf8"), "current");
      assert.equal(readFileSync(join(source, "new test.js"), "utf8"), "uncommitted");
      networks.push(flag(args, "--network"));
      created.push(flag(args, "--name"));
      if (!snapshot) {
        assert.deepEqual(readdirSync(source).sort(), [".gitignore", "new test.js", "tracked.js"]);
        snapshot = source;
      } else {
        assert.equal(source, snapshot);
        assert.equal(readFileSync(join(source, "dependency"), "utf8"), "installed");
      }
      return response();
    }
    if (args[1] === "start") {
      assert.ok(snapshot);
      if (created.length === 1) writeFileSync(join(snapshot, "dependency"), "installed");
      return response(0, "container output");
    }
    if (args[1] === "inspect") return response(0, JSON.stringify({ Status: "exited", ExitCode: created.length === 1 ? 0 : 7 }));
    assert.deepEqual(args.slice(0, 4), ["container", "rm", "--force", "--volumes"]);
    removed.push(args[4]!);
    return response();
  };

  const result = await dockerProjectCheck("npm test", cwd, { image, install: "npm ci --ignore-scripts" }, undefined, undefined, docker);
  assert.equal(result.code, 7);
  assert.equal(result.output, "container output");
  assert.deepEqual(networks, ["bridge", "none"]);
  assert.equal(new Set(created).size, 2);
  assert.deepEqual(removed, created);
  assert.ok(snapshot && !existsSync(snapshot));
  assert.equal(existsSync(join(cwd, "dependency")), false);
});

test("cancelling a running Docker check removes its container", async (t) => {
  const cwd = checkout(t);
  const controller = new AbortController();
  let announceStart!: () => void;
  const started = new Promise<void>((resolve) => { announceStart = resolve; });
  const calls: string[][] = [];
  const docker: DockerCommand = async (args, { signal }) => {
    calls.push(args);
    if (args[0] === "image") return response(0, imageId);
    if (args[1] !== "start") return response();
    assert.equal(signal, controller.signal);
    announceStart();
    return new Promise((resolve) => signal!.addEventListener("abort", () => resolve(response(1)), { once: true }));
  };

  const running = dockerProjectCheck("npm test", cwd, { image }, undefined, controller.signal, docker);
  await Promise.race([started, running]);
  controller.abort();
  const result = await running;
  assert.equal(result.code, 130);
  assert.equal(result.timedOut, false);
  const name = flag(calls[1]!, "--name");
  assert.deepEqual(calls.slice(2), [["container", "start", "--attach", name], ["container", "rm", "--force", "--volumes", name]]);
});

test("a timed-out Docker check still removes its container", async (t) => {
  const cwd = checkout(t);
  const calls: string[][] = [];
  const docker: DockerCommand = async (args) => {
    calls.push(args);
    if (args[0] === "image") return response(0, imageId);
    return args[1] === "start" ? response(1, "time limit", true) : response();
  };

  const result = await dockerProjectCheck("npm test", cwd, { image }, 5_000, undefined, docker);
  assert.equal(result.code, 124);
  assert.equal(result.timedOut, true);
  assert.equal(result.output, "time limit");
  assert.deepEqual(calls.at(-1), ["container", "rm", "--force", "--volumes", flag(calls[1]!, "--name")]);
});

test("a transient Docker cleanup failure preserves the check result after retrying the same container", async (t) => {
  const cwd = checkout(t);
  const removed: string[] = [];
  const docker: DockerCommand = async (args) => {
    if (args[0] === "image") return response(0, imageId);
    if (args[1] === "start") return response(3, "project check output");
    if (args[0] === "container" && args[1] === "inspect") return response(0, '{"Status":"exited","ExitCode":3}');
    if (args[1] === "rm") {
      removed.push(args.at(-1)!);
      if (removed.length === 1) return response(1, "Docker engine temporarily unavailable");
    }
    return response();
  };

  const result = await dockerProjectCheck("npm test", cwd, { image }, undefined, undefined, docker);
  assert.equal(result.code, 3);
  assert.equal(result.output, "project check output");
  assert.equal(removed.length, 2);
  assert.equal(removed[0], removed[1]);
});

test("dependency setup and test containers use the same local image ID", async (t) => {
  const used: string[] = [];
  const docker: DockerCommand = async (args) => {
    if (args[0] === "image") return response(0, `${imageId}\n`);
    if (args[1] === "create") used.push(args.at(-3)!);
    if (args[1] === "inspect") return response(0, '{"Status":"exited","ExitCode":0}');
    return response();
  };

  const checked = await dockerProjectCheck("npm test", checkout(t), { image, install: "npm ci" }, undefined, undefined, docker);
  assert.equal(checked.code, 0);
  assert.deepEqual(used, [imageId, imageId]);
});

test("a disconnected daemon reports the inspect error without trying to pull an image", async (t) => {
  const calls: string[][] = [];
  const docker: DockerCommand = async (args) => {
    calls.push(args);
    return response(1, "Cannot connect to the Docker daemon");
  };

  await assert.rejects(dockerProjectCheck("npm test", checkout(t), { image }, undefined, undefined, docker), /Cannot connect to the Docker daemon/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[1], "inspect");
});

test("pulls a missing image and resolves its ID before creating the check container", async (t) => {
  const operations: string[] = [];
  let pulled = false;
  const docker: DockerCommand = async (args) => {
    if (args[0] === "image") {
      operations.push("inspect image");
      return pulled ? response(0, imageId) : response(1, `Error response from daemon: No such image: ${image}`);
    }
    if (args[0] === "pull") {
      operations.push("pull image");
      pulled = true;
      assert.equal(args[1], image);
    }
    if (args[1] === "create") {
      operations.push("create container");
      assert.equal(args.at(-3), imageId);
    }
    if (args[1] === "inspect") return response(0, '{"Status":"exited","ExitCode":0}');
    return response();
  };

  const result = await dockerProjectCheck("npm test", checkout(t), { image }, undefined, undefined, docker);
  assert.equal(result.code, 0);
  assert.deepEqual(operations, ["inspect image", "pull image", "inspect image", "create container"]);
});

test("stopping during Docker container creation waits for cleanup without starting the container", async (t) => {
  const controller = new AbortController();
  const commands: string[][] = [];
  const docker: DockerCommand = async (args, { signal }) => {
    commands.push(args);
    if (args[0] === "image") return response(0, imageId);
    if (args[1] === "create") {
      assert.equal(signal, undefined);
      controller.abort();
    }
    if (args[1] === "rm") assert.equal(signal, undefined);
    return response();
  };

  const stopped = await dockerProjectCheck("npm test", checkout(t), { image }, undefined, controller.signal, docker);
  assert.equal(stopped.code, 130);
  assert.deepEqual(commands.map(([, operation]) => operation), ["inspect", "create", "rm"]);
  assert.equal(flag(commands[1]!, "--name"), commands[2]?.at(-1));
});

test("persistent Docker cleanup failure identifies the container after a bounded retry", async (t) => {
  const removed: string[] = [];
  const docker: DockerCommand = async (args) => {
    if (args[0] === "image") return response(0, imageId);
    if (args[1] === "inspect") return response(0, '{"Status":"exited","ExitCode":0}');
    if (args[1] === "rm") {
      removed.push(args.at(-1)!);
      return response(1, "fixture cleanup refused");
    }
    return response();
  };

  await assert.rejects(dockerProjectCheck("npm test", checkout(t), { image }, undefined, undefined, docker),
    new RegExp("Could not remove Docker container shipyard-check-[\\w-]+\\. fixture cleanup refused"));
  assert.equal(removed.length, 2);
  assert.equal(removed[0], removed[1]);
});

test("cleanup of a saved check is idempotent when the container is already gone", async () => {
  const name = "shipyard-check-aabbccdd-e111-4000-8000-f00000000000";
  const commands: string[][] = [];
  await removeCheckContainer(name, async (args) => {
    commands.push(args);
    return response(1, `Error response from daemon: No such container: ${name}`);
  });
  assert.deepEqual(commands, [["container", "rm", "--force", "--volumes", name]]);
});

test("cleanup of a saved check never forwards an unrelated container name to Docker", async () => {
  let calls = 0;
  const docker: DockerCommand = async () => { calls++; return response(); };
  await assert.rejects(removeCheckContainer("database", docker), /Invalid name for a saved test container/);
  await assert.rejects(removeCheckContainer("shipyard-check-manual", docker), /Invalid name for a saved test container/);
  assert.equal(calls, 0);
});
