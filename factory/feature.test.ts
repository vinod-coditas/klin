import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { emptyUsage, setAgentRunner } from "./agent.ts";
import type { AgentCall } from "./agent.ts";
import { loadModels } from "./models.ts";
import { runFix } from "./fixflow.ts";
import { runChore, runFeature, runNewProject } from "./featureflow.ts";

process.env.FACTORY_SONAR = "off"; // these tests check the orchestrator, not Sonar: skip the slow scan on every run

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

const SPEC = (o: AgentCall) => { w(o, ".factory/spec.md", "# Spec\n## Acceptance criteria\n1. expired code leaves total\n## Assumptions\n- ISO dates\n"); w(o, ".factory/questions.json", "[]"); };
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
  assert.match(md, /## Assumptions the agents made\n- ISO dates/);
  assert.match(md, /## Human review points\n- plan-01: approved \(auto\)\n/);
  assert.match(readFileSync(`${r.runDir}/reviews/plan-01.md`, "utf8"), /expired code leaves total/);
  assert.match(md, /## Traceability[\s\S]*\| expired code leaves total \| u1 \| `expired code leaves total`<br>`code valid on expiry day` \| `src\/coupon\.ts` \|/);
  assert.equal(JSON.parse(readFileSync(`${r.runDir}/traceability.json`, "utf8"))[0].unit, "u1");
  assert.doesNotMatch(md, /\.factory/); // scratch files are not part of the change

  // the verified change can be put on a branch of a real repo, and only a clean repo accepts it
  const { spawnSync } = await import("node:child_process");
  const { cpSync, rmSync } = await import("node:fs");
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

test("adaptive depth: a small feature with listed criteria skips the planner and still goes red then green", async () => {
  let planned = 0;
  script({ spec: SPEC, plan: (o) => { planned++; PLAN(o); }, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK });
  const r = await runFeature({ src: SRC, task: { title: "Add applyCouponOn to coupon.ts", body: "Return the total unchanged for expired codes." }, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(r.status, "done", r.reason);
  assert.equal(planned, 0);
  assert.equal(r.units[0].acceptance[0], "expired code leaves total");
  assert.match(readAudit(r.runDir).find((s) => s.step === "plan" && s.via).via, /planner skipped/);
});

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

const NP_TASK = { title: "Create a new project from scratch: a slug library", body: "slugify(text) lowercases and joins words with dashes" };
const ARCH = (o: AgentCall) => { w(o, ".factory/architecture.md", "# Architecture\nsrc/slug.ts exports slugify(text: string): string"); };
const e2e = (name: string, call: string, want: string) =>
  `import { test } from "node:test";\nimport assert from "node:assert/strict";\n` +
  `test("${name}", async () => { const m: any = await import("../src/slug.ts"); assert.equal(${call}, ${want}); });\n`;
const NP_PLAN = (o: AgentCall) => w(o, ".factory/plan.json", JSON.stringify([{ id: "u1", title: "slugify", acceptance: ["joins words"], testFile: "test/u1.test.ts" }]));
const NP_UNIT_TEST = (o: AgentCall) => w(o, "test/u1.test.ts", e2e("slugify joins words", 'm.slugify("A b")', '"a-b"'));
const NP_CODE = (o: AgentCall) => w(o, "src/slug.ts", 'export const slugify = (t: string): string => t.trim().toLowerCase().split(/\\s+/).join("-");\n');
const runNp = () => runNewProject({ task: NP_TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });

test("new project: acceptance tests first (red), units build the code, final gate needs the acceptance tests green", async () => {
  script({
    spec: SPEC, architecture: ARCH, plan: NP_PLAN, "unit-test": NP_UNIT_TEST, "unit-code": NP_CODE, review: REVIEW_OK,
    "e2e-test": (o) => w(o, "test/e2e.test.ts", e2e("e2e: slug of 'Hello World'", 'm.slugify("Hello World")', '"hello-world"')),
  });
  const r = await runNp();
  assert.equal(r.status, "done", r.reason);
  assert.equal(r.units[0].status, "done");
  assert.ok(r.newTests.some((n) => n.startsWith("e2e: ")), "acceptance test counted as a new test");
  const a = readAudit(r.runDir);
  assert.ok(a.some((s) => s.step === "e2e-red"));
});

test("new project: acceptance tests that already pass are rejected", async () => {
  script({ spec: SPEC, architecture: ARCH, "e2e-test": (o) => w(o, "test/e2e.test.ts", `import { test } from "node:test";\ntest("e2e: trivially true", () => {});\n`) });
  const r = await runNp();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /could not write failing acceptance tests/);
});

test("new project: acceptance tests not prefixed e2e are rejected", async () => {
  script({ spec: SPEC, architecture: ARCH, "e2e-test": (o) => w(o, "test/e2e.test.ts", e2e("plain name", 'm.slugify("x")', '"x"')) });
  const r = await runNp();
  assert.equal(r.status, "escalated");
});

test("new project: units that pass but leave an acceptance test red do not ship", async () => {
  script({
    spec: SPEC, architecture: ARCH, plan: NP_PLAN, "unit-test": NP_UNIT_TEST, "unit-code": NP_CODE, review: REVIEW_OK,
    "e2e-test": (o) => w(o, "test/e2e.test.ts", e2e("e2e: truncates", 'm.truncate("abcdef", 3)', '"abc"')),
  });
  const r = await runNp();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /e2e: truncates/);
});

const CH_TASK = { title: "Refactor coupon.ts: extract the code normalisation into a helper", body: "No behaviour change." };
const CH_PLAN = (o: AgentCall) => w(o, ".factory/chore-plan.md", "Edit src/coupon.ts: add normalize(code) and use it in applyCoupon and isValidCode.");
const runCh = () => runChore({ src: SRC, task: CH_TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
const edit = (o: AgentCall, from: string, to: string) => { const f = resolve(o.dir, "src/coupon.ts"); writeFileSync(f, readFileSync(f, "utf8").split(from).join(to)); };

test("chore: behaviour-preserving edit passes the same gate and review as a feature", async () => {
  script({ "chore-plan": CH_PLAN, chore: (o) => appendFileSync(resolve(o.dir, "src/coupon.ts"), "\nconst normalize = (c: string) => c.trim().toUpperCase();\nexport const _n = normalize;\n"), review: REVIEW_OK });
  const r = await runCh();
  assert.equal(r.status, "done", r.reason);
  assert.equal(r.newTests.length, 0);
});

test("chore: a change that breaks an existing test is retried, then escalated", async () => {
  script({ "chore-plan": CH_PLAN, chore: (o) => edit(o, "SAVE25: 25", "SAVE25: 26"), review: REVIEW_OK });
  const r = await runCh();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /chore: tests still failing/);
});

test("chore: editing tests is blocked and rolled back", async () => {
  script({ "chore-plan": CH_PLAN, chore: (o) => appendFileSync(resolve(o.dir, "test/coupon.test.ts"), "\n// weakened\n"), review: REVIEW_OK });
  const r = await runCh();
  assert.equal(r.status, "escalated");
  assert.doesNotMatch(readFileSync(`${r.workDir}/test/coupon.test.ts`, "utf8"), /weakened/);
});

test("chore: a plan that says it changes behaviour is handed to a human", async () => {
  script({ "chore-plan": (o) => w(o, ".factory/chore-plan.md", "NOT A CHORE: needs a new discount rule") });
  const r = await runCh();
  assert.equal(r.status, "needs-human");
});

const FIX_SRC = "evals/fixtures/seeded-bug-1";
const FIX_TASK = JSON.parse(readFileSync(`${FIX_SRC}/task.json`, "utf8"));
const fixScript = (extra: Record<string, (o: AgentCall) => void>) => script({
  reproduce: (o) => w(o, "test/repro.test.ts", `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { lineTotal } from "../src/price.ts";\ntest("exactly 10 items get the bulk discount", () => { assert.equal(lineTotal(10, 2), 18); });\n`),
  hypothesize: (o) => w(o, ".factory/hypotheses.json", JSON.stringify([{ cause: "threshold uses > instead of >=", prediction: "lineTotal(10,2) is 20" }])),
  "test-hypotheses": (o) => w(o, ".factory/hypotheses.json", JSON.stringify([{ cause: "threshold uses > instead of >=", prediction: "lineTotal(10,2) is 20", status: "confirmed", evidence: "src/price.ts uses qty > BULK_THRESHOLD" }])),
  patch: (o) => { const f = resolve(o.dir, "src/price.ts"); writeFileSync(f, readFileSync(f, "utf8").replace("qty > BULK_THRESHOLD", "qty >= BULK_THRESHOLD")); },
  ...extra,
});
const runFx = () => runFix({ src: FIX_SRC, task: FIX_TASK, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });

test("fix review: a blocking finding is reworked, the fix is re-verified, then the review approves", async () => {
  let reviews = 0;
  fixScript({
    review: (o) => w(o, ".factory/review.json", JSON.stringify({ findings: ++reviews === 1 ? [finding("major")] : [] })),
    "review-fix": (o) => appendFileSync(resolve(o.dir, "src/price.ts"), "\n// threshold is inclusive\n"),
  });
  const r = await runFx();
  assert.equal(r.status, "fixed", r.reason);
  assert.equal(reviews, 2);
  assert.equal(readAudit(r.runDir).filter((s) => s.step === "regression-diff").length, 2); // re-verified after the rework
});

test("fix review: a rework that edits tests is rolled back and escalated", async () => {
  fixScript({
    review: (o) => w(o, ".factory/review.json", JSON.stringify({ findings: [finding("blocker")] })),
    "review-fix": (o) => appendFileSync(resolve(o.dir, "test/repro.test.ts"), "\n// weakened\n"),
  });
  const r = await runFx();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /rework changed test files/);
});

test("fix review: findings that never clear escalate instead of shipping", async () => {
  fixScript({ review: (o) => w(o, ".factory/review.json", JSON.stringify({ findings: [finding("blocker")] })), "review-fix": () => {} });
  const r = await runFx();
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /still has 1 blocking finding/);
});

test("resume: a run stopped by a provider outage continues without redoing finished steps", async () => {
  let fail = true;
  const calls: string[] = [];
  const phases: Record<string, (o: AgentCall) => void> = { spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK };
  setAgentRunner((o) => {
    calls.push(o.phase);
    if (fail && o.phase === "unit-code") return { ...out(1), providerError: "provider.free-limit: quota" };
    phases[o.phase]?.(o);
    return out();
  });
  const opts = { src: SRC, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT };
  const r1 = await runFeature(opts);
  assert.equal(r1.status, "escalated");
  assert.match(r1.reason!, /provider\.free-limit/);
  assert.deepEqual(calls, ["spec", "plan", "unit-test", "unit-code"]);

  fail = false; calls.length = 0;
  const r2 = await runFeature({ ...opts, resume: r1.runDir });
  assert.equal(r2.status, "done", r2.reason);
  assert.equal(r2.runDir, r1.runDir);
  assert.deepEqual(calls, ["unit-code", "review"]); // spec, plan and the red tests were not redone
  const a = readAudit(r2.runDir);
  assert.equal(a.filter((s) => s.step === "approve-plan").length, 1); // already approved: not asked again
  assert.equal(a.filter((s) => s.step === "baseline").length, 1);
  assert.ok(a.some((s) => s.step === "resume"));
  assert.ok(r2.usage.input >= 10 * 6, "spend of the first attempt still counts"); // spec, plan, unit-test, failed unit-code (10 in each) + resumed calls
  assert.equal(r2.newTests.length, 2);
});

test("resume: a folder with nothing to resume is refused", async () => {
  await assert.rejects(() => runFeature({ src: SRC, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, resume: `${ROOT}/no-such-run` }), /nothing to resume/);
});

test("resume: a chore stopped after its plan is approved continues at the edit", async () => {
  let fail = true;
  const calls: string[] = [];
  setAgentRunner((o) => {
    calls.push(o.phase);
    if (fail && o.phase === "chore") return { ...out(1), providerError: "provider.free-limit: quota" };
    if (o.phase === "chore-plan") CH_PLAN(o);
    if (o.phase === "chore") appendFileSync(resolve(o.dir, "src/coupon.ts"), "\nexport const _n = 1;\n");
    if (o.phase === "review") REVIEW_OK(o);
    return out();
  });
  const r1 = await runCh();
  assert.equal(r1.status, "escalated");
  fail = false; calls.length = 0;
  const r2 = await runChore({ src: SRC, task: CH_TASK, auto: true, modelsPath: `${ROOT}/models.json`, resume: r1.runDir });
  assert.equal(r2.status, "done", r2.reason);
  assert.deepEqual(calls, ["chore", "review"]);
});

test("stack standards: an approving reviewer cannot let a forbidden dependency through; the coder is sent back", async () => {
  const addDep = (o: AgentCall, on: boolean) => {
    const f = resolve(o.dir, "package.json");
    const j = JSON.parse(readFileSync(f, "utf8"));
    j.dependencies = on ? { jsonwebtoken: "9" } : {};
    writeFileSync(f, JSON.stringify(j));
  };
  let reviews = 0, fixPrompt = "";
  script({
    spec: SPEC, plan: PLAN, "unit-test": REDTEST,
    "unit-code": (o) => { GOOD_CODE(o); addDep(o, true); },
    review: (o) => { reviews++; REVIEW_OK(o); }, // the model reviewer sees nothing wrong
    "review-fix": (o) => { fixPrompt = o.prompt; addDep(o, false); },
  });
  const r = await run();
  assert.equal(r.status, "done", r.reason);
  assert.equal(reviews, 2); // blocked once by the stack check, approved after the rework
  assert.match(fixPrompt, /AUTH-1: adds the dependency "jsonwebtoken"/);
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

test("hitl: feedback at the first approval gate sends that step back, then the revised text is approved and the run completes", async () => {
  const { setPrompter } = await import("./human.ts");
  const { route, approvals } = await import("./router.ts");
  const first = approvals("feature", route(TASK).size).includes("prd") ? "spec" : "plan"; // the first gate asked
  const prompts: Record<string, string[]> = { spec: [], plan: [] };
  setAgentRunner((o) => {
    if (o.phase === "spec" || o.phase === "plan") prompts[o.phase].push(o.prompt);
    if (o.phase === "spec") SPEC(o);
    else if (o.phase === "plan") PLAN(o);
    else if (o.phase === "unit-test") REDTEST(o);
    else if (o.phase === "unit-code") GOOD_CODE(o);
    else if (o.phase === "review") REVIEW_OK(o);
    return out();
  });
  const answers = ["make the acceptance criteria more specific"]; // first prompt gets feedback, every later one approves
  setPrompter(async () => answers.shift() ?? "y");
  try {
    const r = await runFeature({ src: SRC, task: TASK, auto: false, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
    assert.equal(r.status, "done", r.reason);
    assert.equal(prompts[first].length, 2); // produced, rejected with feedback, produced again
    assert.match(first === "spec" ? prompts.spec[1] : prompts.plan[1], /make the acceptance criteria more specific/);
    const g = readAudit(r.runDir).filter((x) => x.step === `approve-${first}`);
    assert.deepEqual(g.map((x) => x.approved), [false, true]);
  } finally { setPrompter(undefined); setAgentRunner(undefined); }
});

// ---- change requests: amend (queued, --now) ----
const TEST2 = (o: AgentCall, rewrite = false) => {
  const f = /Create the new file `([^`]+)`/.exec(o.prompt)![1];
  w(o, f, `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport * as m from "../src/coupon.ts";\n` +
    `test("describeCoupon names the code", () => { assert.equal((m as any).describeCoupon(" save10 "), "SAVE10"); });\n`);
  if (rewrite) { // the approved rewrite: drop the test the change made wrong
    const p = resolve(o.dir, "test/coupon.test.ts");
    writeFileSync(p, readFileSync(p, "utf8").replace(/test\("unknown coupon leaves the total unchanged"[\s\S]*?\n\}\);\n\n/, ""));
  }
};
const CODE2 = (o: AgentCall) => appendFileSync(resolve(o.dir, "src/coupon.ts"), `\nexport function describeCoupon(code: string): string { return code.trim().toUpperCase(); }\n`);
const CHANGE = "Also add describeCoupon(code) in src/coupon.ts that returns the trimmed, upper-cased code.";
const changePlan = (extra: object = {}) => (o: AgentCall) => w(o, ".factory/change-plan.json", JSON.stringify({ restart: false, obsoletes: [], rewrites: [], units: [{ title: "describeCoupon", acceptance: ["describeCoupon returns the trimmed upper-cased code"] }], ...extra }));
const runOpts = { src: SRC, task: TASK, modelsPath: `${ROOT}/models.json`, runRoot: ROOT };

test("amend: a queued change is applied between units as a delta plan on top of the finished work", async () => {
  const { postChange } = await import("./inbox.ts");
  let posted = false;
  setAgentRunner((o) => {
    if (o.phase === "spec") SPEC(o); else if (o.phase === "plan") PLAN(o);
    else if (o.phase === "unit-test") (/c1u1/.test(o.prompt) ? TEST2 : REDTEST)(o);
    else if (o.phase === "unit-code") {
      if (!posted && !/c1u1/.test(o.prompt)) { posted = true; postChange(resolve(o.dir, ".."), CHANGE); } // arrives while u1 is being coded, from "another terminal"
      (/c1u1/.test(o.prompt) ? CODE2 : GOOD_CODE)(o);
    } else if (o.phase === "change-plan") changePlan()(o);
    else if (o.phase === "review") REVIEW_OK(o);
    return out();
  });
  const r = await runFeature({ ...runOpts, auto: true });
  assert.equal(r.status, "done", r.reason);
  assert.deepEqual(r.units.map((u) => u.id), ["u1", "c1u1"]); // u1 stayed; the delta unit was added after it
  assert.ok(r.units.every((u) => u.status === "done"));
  const a = readAudit(r.runDir);
  assert.ok(a.some((s) => s.step === "change-applied" && s.id === "c1"));
  assert.ok(readFileSync(`${r.runDir}/inbox/applied/001.json`, "utf8").includes("describeCoupon"));
  assert.match(JSON.parse(readFileSync(`${r.runDir}/run.json`, "utf8")).task.body, /Change request c1/); // run.json carries the cumulative task for resume
  assert.match(readFileSync(`${r.workDir}/.factory/spec.md`, "utf8"), /## Change request c1/);
  assert.ok(r.newTests.includes("describeCoupon names the code"));
});

test("amend --now: the step in flight is rolled back, the run resumes itself and applies the change", async () => {
  const { postChange } = await import("./inbox.ts");
  const { ChangeRequested } = await import("./sandbox.ts");
  let interrupted = false;
  setAgentRunner((o) => {
    if (o.phase === "spec") SPEC(o); else if (o.phase === "plan") PLAN(o);
    else if (o.phase === "unit-test") (/c1u1/.test(o.prompt) ? TEST2 : REDTEST)(o);
    else if (o.phase === "unit-code") {
      if (!interrupted && !/c1u1/.test(o.prompt)) { // `factory amend --now` kills the container mid-step: half-written code, then the interrupt
        interrupted = true; w(o, "src/junk.ts", "export const half = ");
        postChange(resolve(o.dir, ".."), CHANGE, true);
        throw new ChangeRequested();
      }
      (/c1u1/.test(o.prompt) ? CODE2 : GOOD_CODE)(o);
    } else if (o.phase === "change-plan") changePlan()(o);
    else if (o.phase === "review") REVIEW_OK(o);
    return out();
  });
  const r = await runFeature({ ...runOpts, auto: true });
  assert.equal(r.status, "done", r.reason);
  const a = readAudit(r.runDir);
  assert.ok(a.some((s) => s.step === "interrupted" && s.rolledBack === true));
  assert.ok(a.some((s) => s.step === "resume")); // it continued as a resume, not from scratch
  assert.equal(a.filter((s) => s.step === "baseline").length, 1);
  assert.equal(a.filter((s) => s.step === "spec").length, 1); // spec and plan were not redone
  assert.ok(!readFileSync(`${r.workDir}/src/coupon.ts`, "utf8").includes("junk"));
  assert.equal((await import("node:fs")).existsSync(`${r.workDir}/src/junk.ts`), false, "the half-written file was rolled back");
});

test("amend: a change that makes existing tests obsolete is never approved by --auto, and stays queued", async () => {
  const { postChange, pendingChanges } = await import("./inbox.ts");
  let posted = false;
  setAgentRunner((o) => {
    if (o.phase === "spec") SPEC(o); else if (o.phase === "plan") PLAN(o);
    else if (o.phase === "unit-test") REDTEST(o);
    else if (o.phase === "unit-code") { if (!posted) { posted = true; postChange(resolve(o.dir, ".."), CHANGE); } GOOD_CODE(o); }
    else if (o.phase === "change-plan") changePlan({ obsoletes: [{ test: "unknown coupon leaves the total unchanged", why: "unknown codes now throw" }], rewrites: ["test/coupon.test.ts"] })(o);
    return out();
  });
  const r = await runFeature({ ...runOpts, auto: true });
  assert.equal(r.status, "needs-human");
  assert.match(r.reason!, /obsolete[\s\S]*--auto never approves/);
  assert.equal(pendingChanges(r.runDir).length, 1); // not lost: a human decides on resume
  assert.match(readFileSync(`${r.workDir}/test/coupon.test.ts`, "utf8"), /unknown coupon leaves the total unchanged/); // tests untouched
});

test("amend: with a human, approving the obsolete tests lets the tester rewrite exactly those files", async () => {
  const { postChange } = await import("./inbox.ts");
  const { setPrompter } = await import("./human.ts");
  let posted = false;
  setAgentRunner((o) => {
    if (o.phase === "spec") SPEC(o); else if (o.phase === "plan") PLAN(o);
    else if (o.phase === "unit-test") { if (/c1u1/.test(o.prompt)) { assert.match(o.prompt, /test\/coupon\.test\.ts/); TEST2(o, true); } else REDTEST(o); }
    else if (o.phase === "unit-code") { if (!posted && !/c1u1/.test(o.prompt)) { posted = true; postChange(resolve(o.dir, ".."), CHANGE); } (/c1u1/.test(o.prompt) ? CODE2 : GOOD_CODE)(o); }
    else if (o.phase === "change-plan") changePlan({ obsoletes: [{ test: "unknown coupon leaves the total unchanged", why: "unknown codes now throw" }], rewrites: ["test/coupon.test.ts"] })(o);
    else if (o.phase === "review") REVIEW_OK(o);
    return out();
  });
  const shown: string[] = [];
  setPrompter(async (q) => { shown.push(q); return q.includes("[a] apply") ? "a" : "y"; });
  try {
    const r = await runFeature({ ...runOpts, auto: false });
    assert.equal(r.status, "done", r.reason);
    assert.ok(readAudit(r.runDir).some((s) => s.step === "approve-change" && s.approved === true));
    assert.doesNotMatch(readFileSync(`${r.workDir}/test/coupon.test.ts`, "utf8"), /unknown coupon leaves the total unchanged/);
    assert.match(readFileSync(`${r.runDir}/reviews/change-01.md`, "utf8"), /OBSOLETE[\s\S]*unknown codes now throw/); // what the human approved is on record
  } finally { setPrompter(undefined); }
});

// A real git repo (with a bare "private" remote): the run commits every finished unit as the factory and pushes after the final gate.
async function gitSrc() {
  const { cpSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const root = mkdtempSync(resolve(tmpdir(), "factory-git-"));
  const g = (cwd: string, ...a: string[]) => { const r = spawnSync("git", ["-c", "user.name=Real User", "-c", "user.email=real@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const remote = resolve(root, "remote.git"); g(root, "init", "--bare", "-q", "-b", "main", remote);
  const src = resolve(root, "src"); cpSync(SRC, src, { recursive: true });
  g(src, "init", "-q", "-b", "main"); g(src, "remote", "add", "origin", remote); g(src, "add", "-A"); g(src, "commit", "-q", "-m", "base by the user"); g(src, "push", "-q", "origin", "main");
  return { src, remote, g };
}

test("git: --push commits each unit as the factory, then pushes the verified run to main after approval", async () => {
  const f = await gitSrc();
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK });
  const r = await runFeature({ src: f.src, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT, git: { commit: true, push: true } });
  assert.equal(r.status, "done", r.reason);
  assert.equal(r.git!.pushed!.branch, "main");
  const log = f.g(f.remote, "log", "--format=%an|%ae|%cn|%s", "main").split("\n");
  assert.match(log[0], /^Software Factory\|software-factory@factory\.invalid\|Software Factory\|factory: u1 expiry/);
  assert.match(log[1], /^Real User\|/); // the user's own history is unchanged and the factory built on top of it
  assert.equal(log.length, 2);
  assert.match(f.g(f.remote, "show", "--name-only", "--format=", "main"), /test\/u1\.test\.ts/);
  assert.doesNotMatch(f.g(f.remote, "show", "--name-only", "--format=", "main"), /\.factory|\.opencode|task\.json/);
  assert.equal(f.g(f.src, "log", "--format=%an", "-1"), "Real User"); // the source repo itself was never touched
});

test("git: a failed run commits nothing and pushes nothing; --commit alone never pushes", async () => {
  const f = await gitSrc();
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": () => {}, review: REVIEW_OK }); // coder does nothing: unit never goes green
  const bad = await runFeature({ src: f.src, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT, git: { commit: true, push: true } });
  assert.notEqual(bad.status, "done");
  assert.equal(f.g(f.remote, "log", "--format=%an", "main"), "Real User");
  const g2 = await gitSrc();
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK });
  const ok = await runFeature({ src: g2.src, task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT, git: { commit: true } });
  assert.equal(ok.status, "done", ok.reason);
  assert.equal(ok.git!.pushed, undefined);
  assert.equal(g2.g(g2.remote, "log", "--format=%an", "main"), "Real User"); // committed locally in the run, nothing pushed
  const { pushRun } = await import("./gitops.ts");
  const p = await pushRun(ok.runDir, true);
  assert.equal(p.stop, undefined); assert.equal(p.pushed!.commits, 1);
  assert.match(g2.g(g2.remote, "log", "--format=%an", "-1", "main"), /Software Factory/);
});

test("logs: every agent step leaves a transcript folder and the timeline lets you trace the run", async () => {
  const { readdirSync } = await import("node:fs");
  const { timeline } = await import("./logs.ts");
  setAgentRunner((o) => {
    ({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK } as Record<string, (o: AgentCall) => void>)[o.phase]?.(o);
    return { ...out(), stdout: `{"type":"tool_use","part":{"tool":"edit","state":{"status":"completed","input":{"filePath":"src/coupon.ts"}}}}\n{"type":"text","part":{"text":"done with ${o.phase}"}}\n` };
  });
  const r = await run();
  assert.equal(r.status, "done", r.reason);
  const dirs = readdirSync(`${r.runDir}/agents`).sort();
  assert.deepEqual(dirs.slice(0, 3), ["001-spec", "002-plan", "003-unit-test"]);
  const meta = JSON.parse(readFileSync(`${r.runDir}/agents/003-unit-test/meta.json`, "utf8"));
  assert.equal(meta.status, "ok"); assert.equal(meta.phase, "unit-test"); assert.ok(meta.changed.includes("test/u1.test.ts"));
  assert.match(readFileSync(`${r.runDir}/agents/003-unit-test/prompt.md`, "utf8").toLowerCase(), /test/);
  assert.match(readFileSync(`${r.runDir}/agents/003-unit-test/events.jsonl`, "utf8"), /tool_use/);
  assert.match(readFileSync(`${r.runDir}/agents/003-unit-test/reply.md`, "utf8"), /ok/);
  const tl = timeline(r.runDir, { detail: true });
  assert.match(tl, /#1 spec ← \w+ · ok/);
  assert.match(tl, /tool edit src\/coupon\.ts/);
  assert.match(tl, /RESULT: done/);
  assert.match(tl, /agent-start|started/);
});

test("logs: a step that never finished, a violation, and secrets are all visible in the record", async () => {
  const { openAgentLog, scrub, timeline } = await import("./logs.ts");
  process.env.FACTORY_TEST_API_KEY = "sk-live-abcdef123456";
  assert.equal(scrub("key sk-live-abcdef123456 and https://user:pw@host/x"), "key *** and https://***@host/x");
  const dir = `${ROOT}/crashed-run`; mkdirSync(dir, { recursive: true });
  openAgentLog(dir, { seq: 1, phase: "unit-code", agent: "coder", model: "m", startedAt: new Date().toISOString(), status: "running" }, "prompt with sk-live-abcdef123456");
  assert.doesNotMatch(readFileSync(`${dir}/agents/001-unit-code/prompt.md`, "utf8"), /sk-live/);
  assert.match(timeline(dir), /unit-code ← coder NEVER FINISHED/);
  assert.match(timeline(dir), /RESULT: none yet/);
  delete process.env.FACTORY_TEST_API_KEY;
});

test("logs: runs default to <factory root>/factory-logs, wherever the command is typed; FACTORY_LOGS_DIR moves them", async () => {
  const { logsRoot } = await import("./logs.ts");
  const { basename, resolve: rs } = await import("node:path");
  assert.equal(basename(logsRoot()), "factory-logs");
  assert.equal(logsRoot(), rs(process.cwd(), "factory-logs")); // tests run from the factory root
  const was = process.cwd(); process.chdir(rs(was, "evals")); // another folder: same place
  try { assert.equal(logsRoot(), rs(was, "factory-logs")); } finally { process.chdir(was); }
  process.env.FACTORY_LOGS_DIR = "elsewhere-logs";
  try { assert.equal(logsRoot(), rs(was, "elsewhere-logs")); } finally { delete process.env.FACTORY_LOGS_DIR; }
});

// Real browser: a tiny app, a Playwright spec written by the (scripted) tester, headless Chromium in the sandbox container.
async function uiSrc() {
  const { cpSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const src = mkdtempSync(resolve(tmpdir(), "factory-ui-")); cpSync(SRC, src, { recursive: true });
  writeFileSync(resolve(src, "server.mjs"), page("<h1>Coupons</h1>"));
  return src;
}
const page = (body: string) => `import http from "node:http";\nhttp.createServer((q, s) => { s.setHeader("content-type", "text/html"); s.end(${JSON.stringify(`<!doctype html><title>Shop</title>${body}`)}); }).listen(4173);\n`;
const UI_TASK = { ...TASK, ui: { command: "node server.mjs", url: "http://localhost:4173" } };
const UI_PLAN = (o: AgentCall) => w(o, ".factory/plan.json", JSON.stringify([{ id: "u1", title: "apply button", acceptance: ["the page shows an Apply coupon button"], testFile: "test/u1.test.ts", ui: true }]));
const SPEC_OK = (o: AgentCall) => w(o, "test/ui/u1.spec.ts", `import { test, expect } from "@playwright/test";\ntest("shows the apply button", async ({ page }) => {\n  await page.goto("/");\n  await expect(page.getByRole("button", { name: "Apply coupon" })).toBeVisible();\n});\n`);
const APP_CODE = (o: AgentCall) => writeFileSync(resolve(o.dir, "server.mjs"), page(`<h1>Coupons</h1><button>Apply coupon</button>`));

test("ui: a browser unit goes red then green in real headless Chromium, and artifacts are kept", { timeout: 280_000 }, async () => {
  const src = await uiSrc();
  script({ spec: SPEC, plan: UI_PLAN, "unit-test": SPEC_OK, "unit-code": APP_CODE, review: REVIEW_OK });
  const r = await runFeature({ src, task: UI_TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(r.status, "done", r.reason);
  assert.equal(r.units[0].status, "done");
  const audit = readFileSync(`${r.runDir}/audit.jsonl`, "utf8");
  assert.match(audit, /"step":"red"[^\n]*ui: u1\.spec\.ts › shows the apply button/); // the browser test failed before the code existed
  assert.match(audit, /"step":"green"/);
  const { existsSync } = await import("node:fs");
  assert.ok(existsSync(`${r.runDir}/ui/001`), "the red run's screenshots and traces are kept with the run");
});

test("ui: a spec that cannot run is not a red test, and a ui unit without a configured app is refused", { timeout: 280_000 }, async () => {
  const src = await uiSrc();
  const BROKEN = (o: AgentCall) => w(o, "test/ui/u1.spec.ts", `import { test } from "@playwright/test";\nthis is not valid typescript(\n`);
  script({ spec: SPEC, plan: UI_PLAN, "unit-test": BROKEN, "unit-code": APP_CODE, review: REVIEW_OK });
  const bad = await runFeature({ src, task: UI_TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(bad.status, "escalated");
  assert.match(bad.reason!, /could not write failing tests/);
  script({ spec: SPEC, plan: UI_PLAN, "unit-test": SPEC_OK, "unit-code": APP_CODE, review: REVIEW_OK });
  const none = await runFeature({ src: await uiSrc(), task: TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(none.status, "escalated");
  assert.match(none.reason!, /could not find a way to start the app/);
  const badTask = await runFeature({ src: await uiSrc(), task: { ...TASK, ui: { command: "x", url: "https://example.com" } } as typeof TASK, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(badTask.status, "needs-human");
});

// Project checks in the sandbox: type check / lint / build commands and "does the app start".
async function checksSrc(files: Record<string, string>) {
  const { cpSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const src = mkdtempSync(resolve(tmpdir(), "factory-chk-")); cpSync(SRC, src, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(resolve(src, f), body);
  return src;
}
const NO_TODO = `import { readFileSync } from "node:fs";\nif (readFileSync("src/coupon.ts", "utf8").includes("TODO")) { console.error("lint: TODO is not allowed in src/coupon.ts"); process.exit(1); }\n`;
const TODO_CODE = (o: AgentCall) => { GOOD_CODE(o); appendFileSync(resolve(o.dir, "src/coupon.ts"), "// TODO tidy\n"); };
const FIX_LINT = (o: AgentCall) => {
  if (!o.prompt.includes("project checks fail")) return TODO_CODE(o); // first attempt: tests pass but lint fails
  writeFileSync(resolve(o.dir, "src/coupon.ts"), readFileSync(resolve(o.dir, "src/coupon.ts"), "utf8").replace("// TODO tidy\n", ""));
};

test("checks: tests pass but lint fails -> the coder is sent back with the lint output, then the unit completes", async () => {
  const src = await checksSrc({ "lint.mjs": NO_TODO });
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": FIX_LINT, review: REVIEW_OK });
  const m2 = { ...m }; m2.limits = { ...m.limits, maxRetries: 2 }; writeFileSync(`${ROOT}/models2.json`, JSON.stringify(m2));
  const r = await runFeature({ src, task: { ...TASK, checks: { lint: "node lint.mjs" } }, auto: true, modelsPath: `${ROOT}/models2.json`, runRoot: ROOT });
  assert.equal(r.status, "done", r.reason);
  const audit = readFileSync(`${r.runDir}/audit.jsonl`, "utf8");
  assert.match(audit, /"step":"checks"[^\n]*"failed":\["lint"\]/); // the first attempt was caught
  assert.match(audit, /"step":"checks"[^\n]*"failed":\[\][^\n]*"alreadyFailing":\[\]/);
  assert.match(readFileSync(`${r.runDir}/agents/005-unit-code/prompt.md`, "utf8"), /TODO is not allowed/); // the coder saw the lint output
  const { buildPr } = await import("./pr.ts");
  assert.match(buildPr(r.runDir), /Project checks: lint ok/);
});

test("checks: a failing build blocks the final gate; a check that was already failing is not blamed on the run", async () => {
  const bad = await checksSrc({ "build.mjs": `import { readFileSync } from "node:fs";\nif (readFileSync("src/coupon.ts", "utf8").includes("EXPIRY")) { console.error("build: cannot resolve EXPIRY"); process.exit(1); }\n` });
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK });
  const r = await runFeature({ src: bad, task: { ...TASK, checks: { build: "node build.mjs" } }, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(r.status, "escalated");
  assert.match(r.reason!, /final gate: project checks failed[\s\S]*build failed[\s\S]*cannot resolve EXPIRY/);
  const old = await checksSrc({ "lint.mjs": `console.error("lint: broken long before this change"); process.exit(1);\n` });
  script({ spec: SPEC, plan: PLAN, "unit-test": REDTEST, "unit-code": GOOD_CODE, review: REVIEW_OK });
  const ok = await runFeature({ src: old, task: { ...TASK, checks: { lint: "node lint.mjs" } }, auto: true, modelsPath: `${ROOT}/models.json`, runRoot: ROOT });
  assert.equal(ok.status, "done", ok.reason);
  assert.match(readFileSync(`${ok.runDir}/audit.jsonl`, "utf8"), /"alreadyFailing":\["lint"\]/);
  assert.match(readFileSync(`${ok.runDir}/audit.jsonl`, "utf8"), /"step":"checks-baseline"[^\n]*"compared":\[\{"name":"lint","ok":false\}\]/); // the original was checked only because lint failed after the change
  assert.doesNotMatch(readFileSync(`${ok.runDir}/audit.jsonl`, "utf8"), /"step":"checks-baseline"[^\n]*"results"/); // and nothing was run upfront
});

test("checks: the project is actually started; an app that never answers fails the run check", async () => {
  const { runCheck } = await import("./checks.ts");
  const d = await checksSrc({ "server.mjs": page("<h1>up</h1>") });
  const up = runCheck(d, "run", { run: { command: "node server.mjs", url: "http://localhost:4173" } });
  assert.equal(up!.ok, true, up!.output);
  assert.match(up!.output, /app answered/);
  const down = runCheck(d, "run", { run: { command: "node server.mjs", url: "http://localhost:9999" } });
  assert.equal(down!.ok, false);
  assert.match(down!.output, /did not answer at http:\/\/localhost:9999/);
  const crash = runCheck(d, "run", { run: { command: "node -e \"throw new Error('boom at startup')\"", url: "http://localhost:4173" } });
  assert.equal(crash!.ok, false);
  assert.match(crash!.output, /boom at startup/); // the app's own error is shown
});
