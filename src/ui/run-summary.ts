import { stripVTControlCharacters } from "node:util";
import type { RunRecord } from "../store.ts";

const ACTIONS = ["changes", "checks", "revision", "finish"] as const;
export type SummaryActionKind = (typeof ACTIONS)[number];

interface SummaryAction {
  kind: SummaryActionKind;
  label: string;
  request?: string;
}

interface Summary {
  summary: string;
  next: string;
  actions: SummaryAction[];
}

export type RunSummary = { finishedAt: string; playwright?: PlaywrightEvidence } & (
  { status: "ready"; head?: string; brief: Summary } | { status: "unavailable" | "budget" }
);

interface PlaywrightEvidence {
  passed: number;
  passedOnRetry: number;
  skipped: number;
  retriedTests: string[];
}

export function recordedPlaywrightResult(run: RunRecord): PlaywrightEvidence | undefined {
  if (run.status !== "passed") return;
  const gates = new Map(run.stages.flatMap(({ attempts }) => attempts.at(-1)?.gates ?? [])
    .map((gate) => [gate.command, gate]));
  if (run.browserCheck) gates.set(run.browserCheck.command, run.browserCheck);
  for (const { command, code, timedOut, expectFailure, outputTail } of [...gates.values()].reverse()) {
    if (code !== 0 || timedOut || expectFailure) continue;
    const output = stripVTControlCharacters(outputTail);
    const notice = [...output.matchAll(/^::notice title=[^\n]*?Playwright Run Summary::([^\n]*)/gm)].at(-1)?.[1];
    const terminal = /\bplaywright\b/i.test(command) || /^Running \d+ tests? using \d+ workers?/m.test(output) ||
      /^\s*[✓✘]\s+\d+\s+\[[^\]\n]+\]\s+›/m.test(output);
    if (!notice && !terminal) continue;
    const report = notice ? notice.replaceAll(/%0[ad]|%25/gi, (encoded) => ({
      "%0a": "\n", "%0d": "\r", "%25": "%",
    })[encoded.toLowerCase()]!) : output;
    const counts = [...report.matchAll(/^\s*(\d+) (passed|flaky|skipped)(?: \([^\n)]*\))?\s*$/gm)];
    if (!counts.some(([, , kind]) => kind === "passed" || kind === "flaky")) continue;
    const count = (kind: string) => Number(counts.findLast((match) => match[2] === kind)?.[1] ?? 0);
    const passedOnRetry = count("flaky");
    const retriedTests = [...(report.split(/^\s*\d+ flaky\s*$/m).at(-1) ?? "")
      .matchAll(/^\s*(?:\[[^\]\n]+\]\s+›\s+)?[^\n]+?:\d+:\d+\s+›\s+(.+?)\s*$/gm)]
      .slice(0, Math.min(passedOnRetry, 5)).map(([, title]) => title!.slice(0, 250));
    return { passed: count("passed"), passedOnRetry, skipped: count("skipped"), retriedTests };
  }
}

export const RUN_SUMMARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "next", "actions"],
  properties: {
    summary: { type: "string" },
    next: { type: "string" },
    actions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "label", "request"],
        properties: { kind: { type: "string", enum: ACTIONS }, label: { type: "string" }, request: { type: "string" } },
      },
    },
  },
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function parseRunSummary(value: unknown, available: SummaryActionKind[]): Summary | undefined {
  const reply = record(value);
  if (typeof reply?.summary !== "string" || !reply.summary.trim() ||
      typeof reply.next !== "string" || !reply.next.trim() || !Array.isArray(reply.actions)) return;
  const actions: SummaryAction[] = [];
  for (const item of reply.actions.slice(0, 2)) {
    const action = record(item);
    const kind = available.find((candidate) => candidate === action?.kind);
    if (!kind || typeof action?.label !== "string" || !action.label.trim() || actions.some((entry) => entry.kind === kind)) continue;
    const label = action.label.trim().slice(0, 76);
    if (kind === "revision") {
      if (typeof action.request !== "string" || !action.request.trim() || action.request.length > 8_000) continue;
      actions.push({ kind, label, request: action.request.trim() });
    } else {
      actions.push({ kind, label });
    }
  }
  // Closing and starting a new revision convey conflicting recommendations.
  return { summary: reply.summary.trim().slice(0, 950), next: reply.next.trim().slice(0, 500),
    actions: actions.some(({ kind }) => kind === "revision") ? actions.filter(({ kind }) => kind !== "finish") : actions };
}
