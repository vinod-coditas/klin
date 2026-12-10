import { test } from "node:test";
import assert from "node:assert/strict";
import { route, approvals } from "./router.ts";
import { WORKFLOWS } from "./workflows.ts";
import { newFixState, canPatch, recordPatch, onVerifyFailed, regressionDiff } from "./fix.ts";
import type { Snapshot } from "./fix.ts";
import { loadModels, modelFor, validate } from "./models.ts";

// ---- router ----
test("router: bug report -> fix", () => {
  const r = route({ title: "Fix crash when exporting empty report", body: "App throws an error on export." });
  assert.equal(r.type, "fix");
  assert.equal(r.needsHuman, false);
});

test("router: feature request -> feature", () => {
  const r = route({ title: "Add CSV export endpoint" });
  assert.equal(r.type, "feature");
});

test("router: greenfield -> new-project and always L with prd+plan", () => {
  const r = route({ title: "Build a new service from scratch for invoice tracking" });
  assert.equal(r.type, "new-project");
  assert.equal(r.size, "L");
  assert.deepEqual(r.approvals, ["prd", "plan"]);
});

test("router: refactor -> chore, never L", () => {
  const r = route({ title: "Refactor and clean up date helpers across all modules, auth and database layers" });
  assert.equal(r.type, "chore");
  assert.notEqual(r.size, "L");
});

test("router: gibberish -> unknown, needs human", () => {
  const r = route({ title: "hmm" });
  assert.equal(r.type, "unknown");
  assert.equal(r.needsHuman, true);
});

test("router: tie between fix and feature -> needs human", () => {
  const r = route({ title: "Fix and add login" });
  assert.equal(r.needsHuman, true);
});

test("router: labels outweigh body", () => {
  const r = route({ title: "Login page", body: "we should add something", labels: ["bug"] });
  assert.equal(r.type, "fix");
});

test("approvals: small tasks need no gate, fixes gate only when large", () => {
  assert.deepEqual(approvals("feature", "S"), []);
  assert.deepEqual(approvals("fix", "M"), []);
  assert.deepEqual(approvals("fix", "L"), ["root-cause"]);
  assert.deepEqual(approvals("feature", "M"), ["plan"]);
});

test("workflows: every type ends in pr and fix patches only after hypotheses", () => {
  for (const steps of Object.values(WORKFLOWS)) assert.equal(steps.at(-1), "pr");
  const fix = WORKFLOWS.fix;
  assert.ok(fix.indexOf("test-hypotheses") < fix.indexOf("patch"));
  assert.ok(fix.indexOf("baseline") < fix.indexOf("reproduce"));
});

// ---- fix guards ----
const snap = (p: Partial<Snapshot> = {}): Snapshot => ({ passed: [], failed: [], flaky: [], sonarIssues: [], ...p });
const ready = () => {
  const s = newFixState(2);
  s.baseline = snap({ passed: ["a"], failed: ["repro"] });
  s.failingTest = { id: "repro", output: "boom" };
  s.hypotheses = [{ id: "h1", cause: "null deref", prediction: "log shows undefined", status: "confirmed", evidence: "log line 12" }];
  return s;
};

test("fix: patch refused without baseline, repro, or a single confirmed hypothesis", () => {
  const s = newFixState();
  assert.equal(canPatch(s).ok, false);
  const r = ready();
  assert.equal(canPatch(r).ok, true);
  r.hypotheses.push({ id: "h2", cause: "x", prediction: "y", status: "confirmed", evidence: "e" });
  assert.equal(canPatch(r).ok, false); // two confirmed
  const noEv = ready();
  noEv.hypotheses[0].evidence = undefined;
  assert.equal(canPatch(noEv).ok, false);
});

test("fix: one patch attempt per hypothesis, failed verify rejects it and escalates after max cycles", () => {
  const s = ready();
  recordPatch(s);
  assert.throws(() => recordPatch(s), /patch refused/);
  assert.equal(onVerifyFailed(s, "repro still fails"), "hypothesize");
  assert.equal(s.hypotheses[0].status, "rejected");
  assert.match(s.hypotheses[0].evidence!, /repro still fails/);
  s.hypotheses.push({ id: "h2", cause: "off by one", prediction: "p", status: "confirmed", evidence: "e" });
  recordPatch(s);
  assert.equal(onVerifyFailed(s, "again"), "escalate");
});

test("regression diff: repro fixed, nothing new broken -> ok", () => {
  const d = regressionDiff(snap({ passed: ["a"], failed: ["repro"] }), snap({ passed: ["a", "repro"] }), "repro");
  assert.equal(d.ok, true);
  assert.deepEqual(d.fixed, ["repro"]);
});

test("regression diff: a previously passing test now fails -> not ok", () => {
  const d = regressionDiff(snap({ passed: ["a"], failed: ["repro"] }), snap({ passed: ["repro"], failed: ["a"] }), "repro");
  assert.equal(d.ok, false);
  assert.deepEqual(d.newlyFailing, ["a"]);
});

test("regression diff: flaky tests are ignored, new sonar issue blocks", () => {
  const before = snap({ passed: ["a"], failed: ["repro"], flaky: ["f"] });
  const flakyFail = regressionDiff(before, snap({ passed: ["a", "repro"], failed: ["f"] }), "repro");
  assert.equal(flakyFail.ok, true);
  const sonar = regressionDiff(before, snap({ passed: ["a", "repro"], sonarIssues: ["S1"] }), "repro");
  assert.equal(sonar.ok, false);
  assert.deepEqual(sonar.newSonarIssues, ["S1"]);
});

test("regression diff: repro must pass", () => {
  const d = regressionDiff(snap({ failed: ["repro"] }), snap({ failed: ["repro"] }), "repro");
  assert.equal(d.reproPasses, false);
  assert.equal(d.ok, false);
});

// ---- models ----
test("models: shipped models.json is valid and resolves every agent", () => {
  const m = loadModels("models.json");
  const v = validate(m);
  assert.deepEqual(v.errors, []);
  for (const a of Object.keys(m.agents)) assert.match(modelFor(m, a), /\//);
  assert.throws(() => modelFor(m, "nope"), /unknown agent/);
});

test("models: undefined tier and bad model id are errors; same model for reviewer/coder warns", () => {
  const bad = { tiers: { cheap: "nomodel" }, agents: { coder: "mid" }, limits: { maxRetries: 3, maxCycles: 2, stepsPerAgent: 40 } };
  assert.equal(validate(bad).errors.length, 2);
  const same = { tiers: { t: "p/m" }, agents: { coder: "t", reviewer: "t" }, limits: bad.limits };
  assert.equal(validate(same).warnings.length, 1);
});
