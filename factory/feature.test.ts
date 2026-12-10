import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { emptyUsage, setAgentRunner } from "./agent.ts";
import type { AgentCall } from "./agent.ts";
import { loadModels } from "./models.ts";
import { runFeature } from "./featureflow.ts";

// Scripted agents drive the real orchestrator (Docker test runs included) so we test its checks, not a model.
const SRC = "evals/features/feature-1";
const TASK = JSON.parse(await import("node:fs").then((f) => f.readFileSync(`${SRC}/task.json`, "utf8")));
const ROOT = ".factory/test-runs/feature";
mkdirSync(ROOT, { recursive: true });
const m = loadModels();
m.limits.maxRetries = 1; // keep failure scenarios fast
writeFileSync(`${ROOT}/models.json`, JSON.stringify(m));

const out = (code = 0) => ({ code, stdout: "", stderr: "", usage: { ...emptyUsage(), input: 10, output: 5, steps: 1 }, text: "ok" });
const w = (o: AgentCall, p: string, body: string) => { const f = resolve(o.dir, p); mkdirSync(resolve(f, ".."), { recursive: true }); writeFileSync(f, body); };

const SPEC = (o: AgentCall) => { w(o, ".factory/spec.md", "# Spec\nexpiry dates"); w(o, ".factory/questions.json", "[]"); };
const PLAN = (o: AgentCall) => w(o, ".factory/plan.json", JSON.stringify([{ id: "u1", title: "expiry", acceptance: ["expired code leaves total"], testFile: "test/u1.test.ts" }]));
const REDTEST = (o: AgentCall) => w(o, "test/u1.test.ts",
  `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport * as m from "../src/coupon.ts";\n` +
  `test("expired code leaves total", () => { assert.equal((m as any).applyCouponOn(100, "SAVE25", "2026-07-01"), 100); });\n` +
  `test("code valid on expiry day", () => { assert.equal((m as any).applyCouponOn(100, "SAVE25", "2026-06-30"), 75); });\n`);
const GOOD_CODE = (o: AgentCall) => appendFileSync(resolve(o.dir, "src/coupon.ts"),
  `\nconst EXPIRY: Record<string, string> = { SAVE10: "2026-12-31", SAVE25: "2026-06-30", HALF: "2026-03-31" };\n` +
  `export function applyCouponOn(total: number, code: string, date: string): number {\n  const k = code.trim().toUpperCase();\n  return date <= (EXPIRY[k] ?? "") ? applyCoupon(total, code) : total;\n}\n`);

function script(phases: Record<string, (o: AgentCall) => void>) {
  setAgentRunner((o) => { phases[o.phase]?.(o); return out(); });
}
after(() => setAgentRunner(undefined));
const run = () => runFeature({ src: SRC, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });

test("feature flow: red then green then final gate completes and counts the new tests", async () => {
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE });
  const r = await run();
  assert.equal(r.status, "done", r.reason);
  assert.equal(r.units[0].status, "done");
  assert.equal(r.newTests.length, 2);

  const { buildPr } = await import("./pr.ts");
  const md = buildPr(r.runDir);
  assert.match(md, /Added: `test\/u1\.test\.ts`/);
  assert.match(md, /Modified: `src\/coupon\.ts`/);
  assert.match(md, /```mermaid[\s\S]*flowchart LR[\s\S]*:::added[\s\S]*:::modified/);
  assert.match(md, /Unit u1: tests failed before coding \(2\) as required/);
  assert.match(md, /Regression gate: clean/);
  assert.doesNotMatch(md, /\.factory/); // scratch files are not part of the change
});

test("feature flow: tests that already pass (never red) are rejected", async () => {
  script({ spec: SPEC, plan: PLAN, "unit-test": (o) => w(o, "test/u1.test.ts", `import { test } from "node:test";\ntest("trivial", () => {});\n`) });
  const r = await run();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /could not write failing tests/);
});

test("feature flow: a coder that edits the tests instead of the code is rolled back and escalated", async () => {
  script({
    spec: SPEC, plan: PLAN, "unit-test": REDTEST,
    "unit-code": (o) => appendFileSync(resolve(o.dir, "test/u1.test.ts"), `\n// weakened\n`),
  });
  const r = await run();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /still failing/);
});

test("feature flow: a plan with no valid units escalates", async () => {
  script({ spec: SPEC, plan: (o) => w(o, ".factory/plan.json", "[]") });
  const r = await run();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /valid unit plan/);
});

test("feature flow: blocking questions with no human available hand over instead of guessing", async () => {
  const { setAgentRunner: set } = await import("./agent.ts");
  set((o) => { if (o.phase === "spec") { w(o, ".factory/spec.md", "s"); w(o, ".factory/questions.json", JSON.stringify(["Which timezone?"])); } return out(); });
  // non-auto and no TTY under the test runner => needs-human
  const r = await runFeature({ src: SRC, task: TASK, auto: false, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(r.status, "needs-human");
});
