// The admission check: each model jen allows but the base names, in
// src/runtime/models.ts, the evaluation in evals/ that admitted it, and that
// evaluation holds up. It reads only committed files, so CI runs it with no
// key. A model joins the list by an evaluation of it, on side a, against the
// base, on side b, on the same build, of every task, with at least MIN_RUNS
// runs that didn't error for each task on each side, and no task worse.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { BASE, MODELS, type AllowedModel } from "../../src/runtime/models.ts";
import { readSummary, type Summary, type TaskResult } from "./results.ts";

const EVALS = join(import.meta.dirname, "../../evals");
// Fewer give every task an unclear verdict, so an evaluation whose runs all
// errored, or ran once, would pass.
const MIN_RUNS = 30;

// Why the evaluation doesn't admit the model, or null when it does.
function refusal(model: AllowedModel, summary: Summary | undefined): string | null {
  const id = model.id;
  if (model.evaluation === undefined) return `${id} names no evaluation`;
  if (summary === undefined) return `${id}'s evaluation, ${model.evaluation}, isn't in evals/`;
  const at = `${id}'s evaluation, ${model.evaluation},`;
  if (summary.partial) return `${at} was interrupted`;
  if (!summary.allTasks) return `${at} didn't run every task`;
  const [a, b] = summary.sides;
  if (summary.sides.length !== 2 || a!.model !== id || b!.model !== BASE) return `${at} doesn't compare ${id}, on side a, with ${BASE}, on side b`;
  if (a!.build.tree !== b!.build.tree) return `${at} ran its sides on different builds`;
  const result = (task: string, side: string): TaskResult | undefined => summary.results.find((r) => r.task === task && r.side === side);
  for (const { name } of summary.tasks) {
    for (const side of ["a", "b"]) {
      const runs = result(name, side)?.runs ?? 0;
      if (runs < MIN_RUNS) return `${at} has ${runs} runs that didn't error of ${name} on side ${side}, fewer than ${MIN_RUNS}`;
    }
  }
  const worse = summary.comparisons.filter((c) => c.passes.verdict === "worse").map((c) => c.task);
  if (worse.length > 0) return `${at} found it worse than ${BASE} on ${worse.join(", ")}`;
  return null;
}

const read = (model: AllowedModel): Summary | undefined => {
  if (model.evaluation === undefined || !existsSync(join(EVALS, model.evaluation, "summary.json"))) return undefined;
  return readSummary(join(EVALS, model.evaluation));
};

describe("each model jen allows but the base", () => {
  test.each(MODELS.filter((m) => m.id !== BASE).map((m) => [m.id, m] as const))("%s was admitted by its evaluation", (_, model) => {
    expect(refusal(model, read(model))).toBeNull();
  });
});

describe("an evaluation", () => {
  const TERRA: AllowedModel = { id: "openai/gpt-6.1-terra", use: "", evaluation: "2026-12-13T0000-abcdef" };
  const build = (tree: string) => ({ ref: null, tree, commit: "c", dirty: false });
  const result = (task: string, side: string, runs: number): TaskResult => ({ task, side, runs, passes: runs, errored: 0, interval: [0, 1], faults: {}, median: { durationMs: null, calls: null, tokens: null } });
  const admitting = (): Summary => ({
    id: "abcdef",
    command: "npm run eval -- --model openai/gpt-6.1-terra --against-model openai/gpt-6-luna --runs 30",
    started: "s",
    ended: "e",
    partial: false,
    allTasks: true,
    sides: [
      { side: "a", build: build("t"), model: TERRA.id },
      { side: "b", build: build("t"), model: BASE },
    ],
    tasks: [
      { name: "direct", hash: "h1" },
      { name: "relay", hash: "h2" },
    ],
    results: [result("direct", "a", 30), result("direct", "b", 30), result("relay", "a", 30), result("relay", "b", 30)],
    comparisons: [
      { task: "direct", passes: { p: 1, verdict: "unclear" }, duration: { p: 1, direction: "unclear", ratio: 1 }, tokens: null },
      { task: "relay", passes: { p: 0.01, verdict: "better" }, duration: { p: 1, direction: "unclear", ratio: 1 }, tokens: null },
    ],
    chanceFlags: 0.1,
    errors: [],
  });

  test("of every task, against the base on the same build, with enough runs and none worse, admits the model", () => {
    expect(refusal(TERRA, admitting())).toBeNull();
  });

  test.each<[string, AllowedModel, Summary | undefined, RegExp]>([
    ["none named", { ...TERRA, evaluation: undefined }, undefined, /^openai\/gpt-6\.1-terra names no evaluation$/],
    ["one missing from evals/", TERRA, undefined, /^openai\/gpt-6\.1-terra's evaluation, .*, isn't in evals\/$/],
    ["a partial one", TERRA, { ...admitting(), partial: true }, /^openai\/gpt-6\.1-terra's .* was interrupted$/],
    ["one without every task", TERRA, { ...admitting(), allTasks: false }, /^openai\/gpt-6\.1-terra's .* didn't run every task$/],
    ["one of another model", TERRA, { ...admitting(), sides: [{ side: "a", build: build("t"), model: "openai/gpt-6.2-sol" }, admitting().sides[1]!] }, /^openai\/gpt-6\.1-terra's .* doesn't compare/],
    ["one against another model than the base", TERRA, { ...admitting(), sides: [admitting().sides[0]!, { side: "b", build: build("t"), model: "openai/gpt-6.2-sol" }] }, /^openai\/gpt-6\.1-terra's .* doesn't compare/],
    ["one of a single side", TERRA, { ...admitting(), sides: [admitting().sides[0]!] }, /^openai\/gpt-6\.1-terra's .* doesn't compare/],
    ["sides on different builds", TERRA, { ...admitting(), sides: [admitting().sides[0]!, { side: "b", build: build("u"), model: BASE }] }, /^openai\/gpt-6\.1-terra's .* ran its sides on different builds$/],
    ["a task with fewer runs that didn't error on a side", TERRA, { ...admitting(), results: admitting().results.map((r) => (r.task === "relay" && r.side === "b" ? { ...r, runs: 29, errored: 1 } : r)) }, /^openai\/gpt-6\.1-terra's .* has 29 runs that didn't error of relay on side b, fewer than 30$/],
    ["a task with no result on a side", TERRA, { ...admitting(), results: admitting().results.filter((r) => !(r.task === "direct" && r.side === "a")) }, /has 0 runs that didn't error of direct on side a/],
    ["a worse verdict", TERRA, { ...admitting(), comparisons: admitting().comparisons.map((c) => (c.task === "direct" ? { ...c, passes: { p: 0.001, verdict: "worse" as const } } : c)) }, /^openai\/gpt-6\.1-terra's .* found it worse than openai\/gpt-6-luna on direct$/],
  ])("refuses the model, naming it, with %s", (_, model, summary, message) => {
    expect(refusal(model, summary)).toMatch(message);
  });
});
