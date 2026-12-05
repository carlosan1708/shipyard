import type { Target } from "./config.ts";

const SAFE_PATH = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const SPEC = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;
export const MAX_PLAYWRIGHT_SPECS = 50;

export function parseFocusedPlaywright(value: unknown, name: string): Target["focusedPlaywright"] {
  if (value === undefined) return;
  const config = value as { command?: unknown; directory?: unknown } | null;
  if (typeof config?.command !== "string" || !config.command.trim() ||
      typeof config.directory !== "string" || !SAFE_PATH.test(config.directory)) {
    throw new Error(`targets.${name}.focusedPlaywright needs a command and a repository-relative test directory`);
  }
  return { command: config.command.trim(), directory: config.directory };
}

export function isPlaywrightSpec(target: Target, path: unknown): path is string {
  return typeof path === "string" && path.length <= 240 && SAFE_PATH.test(path) && SPEC.test(path) &&
    Boolean(target.focusedPlaywright && path.startsWith(`${target.focusedPlaywright.directory}/`));
}

export function parsePlaywrightSpecs(target: Target, value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (!target.focusedPlaywright) throw new Error("This repository has no focused Playwright command configured.");
  if (!Array.isArray(value) || !value.length || value.length > MAX_PLAYWRIGHT_SPECS ||
      !value.every((path) => isPlaywrightSpec(target, path))) {
    throw new Error(`Enter 1–${MAX_PLAYWRIGHT_SPECS} test file paths under ${target.focusedPlaywright.directory}/.`);
  }
  return [...new Set<string>(value)];
}

/** Preserve the unit gate and replace only the configured end-to-end command. */
export function scopedPlaywrightTarget(target: Target, files: string[] | undefined): Target {
  const selected = parsePlaywrightSpecs(target, files);
  if (!selected) return target;
  const quote = process.platform === "win32" ? '"' : "'";
  // Playwright matches positional regexes against the full path to each spec.
  const filters = selected.map((file) => `${quote}[/\\\\]${file.replaceAll(".", "[.]").replaceAll("/", "[/\\\\]")}$${quote}`);
  return { ...target, e2e: [target.focusedPlaywright!.command, ...filters].join(" ") };
}

export const PLAYWRIGHT_SUGGESTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["files", "reason"],
  properties: {
    files: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
  },
};
