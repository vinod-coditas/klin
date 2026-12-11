import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const REVIEW_OK = (o: AgentCall) => w(o, ".factory/review.json", '{"findings":[]}');
const finding = (severity: string) => ({ severity, category: "quality", file: "src/coupon.ts", message: "duplicated discount logic", fix: "reuse applyCoupon" });

function script(phases: Record<string, (o: AgentCall) => void>) {
  setAgentRunner((o) => { phases[o.phase]?.(o); return out(); });
}
after(() => setAgentRunner(undefined));
const run = () => runFeature({ src: SRC, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });

test("feature flow: red then green then final gate completes and counts the new tests", async () => {
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK });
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

  // the verified change can be put on a branch of a real repo, and only a clean repo accepts it
  const { spawnSync } = await import("node:child_process");
  const { cpSync, rmSync, readFileSync, writeFileSync } = await import("node:fs");
  const { applyRun } = await import("./apply.ts");
  const repo = `${ROOT}/target-repo`;
  rmSync(repo, { recursive: true, force: true });
  cpSync(SRC, repo, { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd: repo, encoding: "utf8" });
  g("init", "-q"); g("add", "-A"); g("commit", "-q", "-m", "init");
  const patch = readFileSync(`${r.runDir}/patch.diff`, "utf8");
  assert.match(patch, /^diff --git a\/src\/coupon\.ts b\/src\/coupon\.ts/m);
  assert.doesNotMatch(patch, /\.factory|\.opencode/);
  writeFileSync(`${repo}/dirty.txt`, "x");
  assert.throws(() => applyRun(r.runDir, repo), /uncommitted changes/);
  rmSync(`${repo}/dirty.txt`);
  const a = applyRun(r.runDir, repo);
  assert.match(a.branch, /^factory\/feature-/);
  assert.equal(a.files, 2);
  assert.match(readFileSync(`${repo}/src/coupon.ts`, "utf8"), /applyCouponOn/);
  assert.match(g("rev-parse", "--abbrev-ref", "HEAD").stdout, /factory\/feature-/);
});

const readAudit = (runDir: string) => readFileSync(`${runDir}/audit.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("review: a blocking finding goes back to the coder, the gate reruns, then the review approves", async () => {
  let reviews = 0;
  const prompts: string[] = [];
  script({
    spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE,
    review: (o) => w(o, ".factory/review.json", JSON.stringify({ findings: ++reviews === 1 ? [finding("major"), finding("minor")] : [finding("minor")] })),
    "review-fix": (o) => { prompts.push(o.prompt); appendFileSync(resolve(o.dir, "src/coupon.ts"), "\n// reuse applyCoupon\n"); },
  });
  const r = await run();
  assert.equal(r.status, "done", r.reason);
  assert.equal(reviews, 2);
  assert.match(prompts[0], /\[major\/quality\] src\/coupon\.ts: duplicated discount logic Suggested fix: reuse applyCoupon/);
  assert.doesNotMatch(prompts[0], /\[minor\//); // only blocking findings are sent back
  const a = readAudit(r.runDir);
  assert.deepEqual(a.filter((s) => s.step === "review" && s.round).map((s) => s.blocking), [1, 0]); // orchestrator summaries (agent-call lines have no round)
  assert.equal(a.filter((s) => s.step === "final-gate").length, 2); // gate reran after the rework
});

test("review: the verdict comes from the findings, so 'approve' with a blocker still blocks, until rounds run out", async () => {
  let fixes = 0;
  script({
    spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE,
    review: (o) => w(o, ".factory/review.json", JSON.stringify({ verdict: "approve", findings: [finding("blocker")] })),
    "review-fix": () => { fixes++; },
  });
  const r = await run();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /still has 1 blocking finding\(s\) after 2 rework round/);
  assert.equal(fixes, 2);
});

test("review: an invalid review is not an approval", async () => {
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: (o) => w(o, ".factory/review.json", '{"verdict":"approve"}') });
  const r = await run();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /no valid review/);
});

test("review: a rework that edits tests is rolled back and escalated", async () => {
  script({
    spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE,
    review: (o) => w(o, ".factory/review.json", JSON.stringify({ findings: [finding("major")] })),
    "review-fix": (o) => appendFileSync(resolve(o.dir, "test/u1.test.ts"), "\n// weakened\n"),
  });
  const r = await run();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /rework changed test files/);
  assert.doesNotMatch(readFileSync(`${r.workDir}/test/u1.test.ts`, "utf8"), /weakened/);
});

test("review: parseReview accepts an empty approval and rejects malformed findings", async () => {
  const { parseReview } = await import("./review.ts");
  assert.deepEqual(parseReview({ findings: [] }), []);
  assert.equal(parseReview({}), undefined);
  assert.equal(parseReview({ findings: [{ severity: "huge", message: "x" }] }), undefined);
  assert.equal(parseReview({ findings: [{ severity: "major", message: "  " }] }), undefined);
  assert.equal(parseReview({ findings: [{ severity: "minor", message: "ok" }] })![0].category, "quality");
});

test("router fallback: model is used only for unclear tasks, never overrides rules, bad answers go to a human", async () => {
  const { routeTask, parseClassification } = await import("./classify.ts");
  const calls: string[] = [];
  const reply = (text: string, providerError?: string) => setAgentRunner((o) => { calls.push(o.prompt); return { ...out(), text, providerError }; });

  reply('{"type":"fix"}');
  const clear = routeTask({ title: "Crash on startup: error in config loader" }, m, `${ROOT}/classify`);
  assert.equal(clear.by, "rules"); // rules were confident: model never called
  assert.equal(calls.length, 0);

  reply('Sure! {"type":"fix","reason":"login should work but does not"}');
  const vague = routeTask({ title: "Users get logged out randomly after about ten minutes" }, m, `${ROOT}/classify`);
  assert.equal(vague.by, "model");
  assert.equal(vague.type, "fix");
  assert.equal(vague.needsHuman, false);
  assert.equal(calls.length, 1);

  reply('{"type":"unknown","reason":"too vague"}');
  assert.equal(routeTask({ title: "Make the app better" }, m, `${ROOT}/classify`).needsHuman, true);
  reply("I think it is a bug");
  assert.equal(routeTask({ title: "Make the app better" }, m, `${ROOT}/classify`).needsHuman, true);
  reply('{"type":"banana"}');
  assert.equal(routeTask({ title: "Make the app better" }, m, `${ROOT}/classify`).needsHuman, true);
  reply("", "provider.free-limit: quota");
  const down = routeTask({ title: "Make the app better" }, m, `${ROOT}/classify`);
  assert.equal(down.needsHuman, true); // provider down: fall back to a human, never guess
  assert.match(down.reasons.join(" "), /model unavailable/);
  assert.equal(parseClassification("{}").type, "unknown");
});

test("codebase profile reaches the spec, plan, test and code prompts", async () => {
  const seen: Record<string, string> = {};
  setAgentRunner((o) => {
    seen[o.phase] = o.prompt;
    if (o.phase === "spec") SPEC(o);
    if (o.phase === "plan") PLAN(o);
    if (o.phase === "unit-test") REDTEST(o);
    if (o.phase === "unit-code") GOOD_CODE(o);
    return out();
  });
  await run();
  for (const ph of ["spec", "plan", "unit-test", "unit-code"]) assert.match(seen[ph], /Repository profile \(generated from the code/, ph);
  assert.match(seen["unit-code"], /node:test/); // facts from the fixture, not boilerplate
  assert.match(seen["unit-code"], /Engineering standards you must follow/);
});

test("apply: a run that did not succeed is refused", async () => {
  const { applyRun } = await import("./apply.ts");
  script({ spec: SPEC, plan: (o) => w(o, ".factory/plan.json", "[]") });
  const r = await run();
  assert.throws(() => applyRun(r.runDir, "."), /only verified runs can be applied/);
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
