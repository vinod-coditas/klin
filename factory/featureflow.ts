import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { route, approvals } from "./router.ts";
import type { Task } from "./router.ts";
import { loadModels } from "./models.ts";
import { prepareWorkdir } from "./sandbox.ts";
import { baseline, runTests } from "./tests.ts";
import { emptyUsage, totalTokens, ProviderError } from "./agent.ts";
import type { Usage } from "./agent.ts";
import { restore } from "./files.ts";
import { analyze } from "./sonar.ts";
import { approve, ask } from "./human.ts";
import { writeMeta } from "./pr.ts";
import { profile } from "./scout.ts";
import { blocking, formatFindings, runReview } from "./review.ts";
import { audit, overBudget, readJson, saveCopy, sonarStart, spent, step } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";

export interface Unit { id: string; title: string; acceptance: string[]; testFile: string; status?: "done" | "failed" }

export interface FeatureResult {
  status: "done" | "escalated" | "needs-human";
  reason?: string;
  runDir: string;
  workDir?: string;
  sonar: "checked" | "skipped";
  units: Unit[];
  changed: string[];
  newTests: string[]; // tests added by the feature
  seconds: number;
  usage: Usage;
  usageByAgent: Record<string, Usage>;
}

type BuildOpts = { task: Task; auto?: boolean; modelsPath?: string; runRoot?: string };
export type BuildKind = "feature" | "new-project" | "chore";
export const E2E_PREFIX = "e2e: "; // acceptance tests written first for a new project; red until the units make them pass
export const SCAFFOLD = "templates/node-ts"; // dependency-free Node + TypeScript starting point (the sandbox cannot reach a package registry)

export const runFeature = (opts: BuildOpts & { src: string }): Promise<FeatureResult> => runBuild("feature", opts);

export const runChore = (opts: BuildOpts & { src: string }): Promise<FeatureResult> => runBuild("chore", opts);

export function runNewProject(opts: BuildOpts & { template?: string }): Promise<FeatureResult> {
  return runBuild("new-project", opts);
}

// Feature = spec -> plan -> per unit (tests first, must fail; then code, must pass) -> full regression + Sonar -> review.
// New project = PRD -> architecture -> acceptance tests first -> the same unit loop -> same final gate and review.
// The orchestrator checks every claim itself (red before green, tests untouched by the coder); agents never grade themselves.
async function runBuild(kind: BuildKind, opts: BuildOpts & { src?: string; template?: string }): Promise<FeatureResult> {
  const t0 = Date.now();
  const auto = opts.auto ?? false;
  const models = loadModels(opts.modelsPath);
  const runDir = resolve(opts.runRoot ?? ".factory/runs", `${kind}-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  let src = opts.src ?? "";
  if (kind === "new-project") { // start from a copy of the scaffold, so "what changed" is everything the agents built on top of it
    src = resolve(runDir, "scaffold");
    cpSync(resolve(opts.template ?? SCAFFOLD), src, { recursive: true });
  }
  writeMeta(runDir, { kind, src: resolve(src), task: opts.task });
  let sonar: FeatureResult["sonar"] = "skipped";
  let units: Unit[] = [];
  let newTests: string[] = [];
  const finish = (c: BaseCtx | undefined, status: FeatureResult["status"], reason?: string): FeatureResult => {
    const res: FeatureResult = {
      status, reason, runDir, workDir: c?.work, sonar, units, changed: [], newTests, seconds: (Date.now() - t0) / 1000,
      usage: c ? spent(c) : emptyUsage(), usageByAgent: c?.usage ?? {},
    };
    writeFileSync(resolve(runDir, "result.json"), JSON.stringify(res, null, 2));
    return res;
  };

  const rt = route(opts.task);
  if (rt.type !== kind) return finish(undefined, "needs-human", `router: type=${rt.type}, expected ${kind} (${rt.reasons.join(", ")})`);
  const gates = approvals(rt.type, rt.size);
  const maxUnits = kind === "new-project" ? 6 : 4;
  const isE2e = (name: string) => kind === "new-project" && name.startsWith(E2E_PREFIX);

  const c: BaseCtx = { work: prepareWorkdir(src, runDir), runDir, models, task: opts.task, usage: {} };
  try {
    const { maxRetries } = models.limits;
    const vars = { title: opts.task.title, body: opts.task.body ?? "", profile: profile(c.work) };
    const base = baseline(c.work);
    audit(c, { step: "baseline", passed: base.passed.length, failed: base.failed, flaky: base.flaky });
    if (base.failed.length) return finish(c, "needs-human", `baseline is not green (${base.failed.length} failing); a feature needs a clean start`);
    const sonarKey = `${kind}-${runDir.split(/[\\/]/).pop()}`;
    const sonarCfg = await sonarStart(c, sonarKey, base);
    sonar = sonarCfg ? "checked" : "skipped";

    // 4. final gate: nothing that passed before may fail; no new Sonar issues. Rerun after every review rework.
    const gate = async (): Promise<string | undefined> => {
      const end = runTests(c.work);
      const broke = base.passed.filter((n) => !end.passed.includes(n) && !base.flaky.includes(n));
      newTests = end.passed.filter((n) => !base.passed.includes(n));
      let newIssues: string[] = [];
      if (sonarCfg) {
        try {
          const before = new Set(base.sonarIssues);
          newIssues = (await analyze(c.work, sonarKey, sonarCfg)).map((i) => i.key).filter((k) => !before.has(k));
        } catch (e) {
          return `Sonar gate could not run after the change: ${String((e as Error).message).slice(0, 200)}`;
        }
      }
      audit(c, { step: "final-gate", failed: end.failed, broke, newTests: newTests.length, newSonarIssues: newIssues });
      if (end.failed.length || broke.length) return `final gate: failing tests ${[...end.failed, ...broke].join(", ")}`;
      if (newIssues.length) return `final gate: ${newIssues.length} new Sonar issue(s) introduced`;
      return undefined;
    };
    const finishUp = async (): Promise<FeatureResult> => {
    const failed = await gate();
    if (failed) return finish(c, "escalated", failed);

    // 5. code review: findings decide, not the reviewer's own verdict. Blocker/major findings go back to the coder (tests locked).
    const maxRounds = models.limits.maxCycles;
    for (let round = 1; ; round++) {
      if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
      const rv = runReview(c, kind, { src, vars, maxAttempts: maxRetries });
      if (!rv.parsed) return finish(c, "escalated", `reviewer produced no valid review after ${maxRetries} attempts`);
      const must = blocking(rv.findings);
      audit(c, { step: "review", round, findings: rv.findings.length, blocking: must.length, items: rv.findings.map((f) => `${f.severity}/${f.category}: ${f.message.slice(0, 120)}`) });
      if (!must.length) break;
      if (round > maxRounds) return finish(c, "escalated", `review still has ${must.length} blocking finding(s) after ${maxRounds} rework round(s): ${must.map((f) => f.message.slice(0, 80)).join(" | ")}`);
      const pre = resolve(runDir, `pre-review-fix-${round}`);
      saveCopy(c.work, pre);
      const s = step(c, kind, "review-fix", "coder", { ...vars, findings: formatFindings(must) });
      if (s.bad.length) { restore(pre, c.work, s.bad, []); return finish(c, "escalated", `review rework changed test files (${s.bad.join(", ")}); rolled back`); }
      const again = await gate();
      if (again) return finish(c, "escalated", `after review rework: ${again}`);
    }
    return finish(c, "done");
    };

    // Chore: plan (approved), one behaviour-preserving edit with tests locked; the same final gate and review as a feature.
    if (kind === "chore") {
      step(c, kind, "chore-plan", "planner", { ...vars });
      const plan = (() => { try { return readFileSync(resolve(c.work, ".factory", "chore-plan.md"), "utf8"); } catch { return ""; } })();
      if (!plan.trim()) return finish(c, "escalated", "chore plan step produced no .factory/chore-plan.md");
      if (/^\s*NOT A CHORE:/im.test(plan)) return finish(c, "needs-human", `planner says this changes behaviour, so it is not a chore: ${plan.split("\n").find((l) => /NOT A CHORE:/i.test(l))}`);
      if (gates.includes("plan")) {
        const g = await approve(auto, "plan", plan.slice(0, 3000));
        audit(c, { step: "approve-plan", ...g });
        if (!g.approved) return finish(c, "needs-human", g.mode === "unavailable" ? "plan approval needed, no human available" : `plan rejected: ${g.feedback}`);
      }
      let fb = "";
      let ok = false;
      for (let attempt = 1; attempt <= maxRetries && !ok; attempt++) {
        if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
        const pre = resolve(runDir, "pre-chore");
        saveCopy(c.work, pre);
        const s = step(c, kind, "chore", "coder", { ...vars, plan, feedback: fb && `\n${fb}\n` });
        if (s.bad.length) { restore(pre, c.work, s.bad, []); fb = `You changed test files (${s.bad.join(", ")}). Tests are locked.`; continue; }
        const t = runTests(c.work);
        const broke = base.passed.filter((n) => !t.passed.includes(n) && !base.flaky.includes(n));
        if (!t.failed.length && !broke.length) { ok = true; audit(c, { step: "chore-green", passed: t.passed.length }); }
        else fb = `Tests fail after your change: ${[...t.failed, ...broke].join(", ")}.\n${t.raw.slice(-1200)}`;
      }
      if (!ok) return finish(c, "escalated", `chore: tests still failing after ${maxRetries} attempts`);
      return finishUp();
    }

    // 1. spec, with questions to the human (CLI) when something blocks
    let answers = "";
    for (let round = 1; round <= 2; round++) {
      step(c, kind, "spec", "spec", { ...vars, answers: answers || "(none yet)" });
      const qs = (readJson<string[]>(resolve(c.work, ".factory", "questions.json")) ?? []).filter((q) => typeof q === "string");
      if (!qs.length || round === 2) break;
      const a = await ask(auto, qs);
      audit(c, { step: "questions", questions: qs, mode: a.mode });
      if (!a.answers) return finish(c, "needs-human", "agent has blocking questions and no human is available");
      answers = qs.map((q, i) => `Q: ${q}\nA: ${a.answers![i]}`).join("\n");
    }
    const specText = (() => { try { return readFileSync(resolve(c.work, ".factory", "spec.md"), "utf8"); } catch { return ""; } })();
    if (!specText.trim()) return finish(c, "escalated", "spec step produced no .factory/spec.md");
    if (gates.includes("prd")) {
      const g = await approve(auto, "spec", specText.slice(0, 3000));
      audit(c, { step: "approve-spec", ...g });
      if (!g.approved) return finish(c, "needs-human", g.mode === "unavailable" ? "spec approval needed, no human available" : `spec rejected: ${g.feedback}`);
    }

    // 1b. new project only: architecture (approved at the same gate level as the PRD), then acceptance tests that must fail first
    const pending = new Set<string>(); // acceptance tests that are expected to fail until the units are done
    if (kind === "new-project") {
      const archFile = resolve(c.work, ".factory", "architecture.md");
      step(c, kind, "architecture", "planner", { ...vars });
      const arch = (() => { try { return readFileSync(archFile, "utf8"); } catch { return ""; } })();
      if (!arch.trim()) return finish(c, "escalated", "architecture step produced no .factory/architecture.md");
      if (gates.includes("prd")) {
        const g = await approve(auto, "architecture", arch.slice(0, 3000));
        audit(c, { step: "approve-architecture", ...g });
        if (!g.approved) return finish(c, "needs-human", g.mode === "unavailable" ? "architecture approval needed, no human available" : `architecture rejected: ${g.feedback}`);
      }
      let fb = "";
      for (let attempt = 1; attempt <= maxRetries && !pending.size; attempt++) {
        if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
        const pre = resolve(runDir, "pre-e2e");
        saveCopy(c.work, pre);
        const s = step(c, kind, "e2e-test", "tester", { ...vars, feedback: fb && `\n${fb}\n` }, (p, before) => p === "test/e2e.test.ts" && !before.has(p));
        if (s.bad.length) { restore(pre, c.work, s.bad, []); fb = `You changed files you may not touch: ${s.bad.join(", ")}. Only add test/e2e.test.ts.`; continue; }
        const t = runTests(c.work);
        const fresh = t.failed.filter((n) => !base.passed.includes(n));
        const broke = base.passed.filter((n) => !t.passed.includes(n));
        if (fresh.length && fresh.every(isE2e) && !broke.length) { fresh.forEach((n) => pending.add(n)); audit(c, { step: "e2e-red", failing: fresh }); }
        else fb = broke.length ? `Existing tests broke: ${broke.join(", ")}.` : !fresh.length ? "None of your acceptance tests failed. They must fail now because the app does not exist yet." : `Every test name must start with "${E2E_PREFIX}". Offending: ${fresh.filter((n) => !isE2e(n)).join(", ")}`;
      }
      if (!pending.size) return finish(c, "escalated", "could not write failing acceptance tests");
    }

    // 2. plan into units
    let feedback = "";
    for (let attempt = 1; attempt <= maxRetries && !units.length; attempt++) {
      step(c, kind, "plan", "planner", { ...vars, feedback });
      const p = readJson<Unit[]>(resolve(c.work, ".factory", "plan.json"));
      const ok = Array.isArray(p) && p.length >= 1 && p.length <= maxUnits && p.every((u) => u.id && u.title && Array.isArray(u.acceptance) && u.acceptance.length && /^test\/[\w.-]+\.test\.ts$/.test(u.testFile ?? ""));
      if (ok) units = p!; else feedback = `Your last plan.json was missing or invalid. Write a JSON array of 1-${maxUnits} units with id, title, acceptance[] and testFile (test/<id>.test.ts).`;
    }
    if (!units.length) return finish(c, "escalated", "could not produce a valid unit plan");
    audit(c, { step: "plan", units: units.map((u) => u.id) });
    if (gates.includes("plan")) {
      const g = await approve(auto, "plan", units.map((u) => `${u.id}: ${u.title}\n   ${u.acceptance.join("\n   ")}`).join("\n"));
      audit(c, { step: "approve-plan", ...g });
      if (!g.approved) return finish(c, "needs-human", g.mode === "unavailable" ? "plan approval needed, no human available" : `plan rejected: ${g.feedback}`);
    }

    // 3. each unit: red then green
    const known = new Set(base.passed);
    for (const u of units) {
      const uv = { profile: vars.profile, unitId: u.id, unitTitle: u.title, acceptance: u.acceptance.map((a) => `- ${a}`).join("\n"), testFile: u.testFile };
      // red: new test file only; its tests must fail, and nothing that passed may break
      let red = false;
      feedback = "";
      for (let attempt = 1; attempt <= maxRetries && !red; attempt++) {
        if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
        const pre = resolve(runDir, `pre-${u.id}-test`);
        saveCopy(c.work, pre);
        const s = step(c, kind, "unit-test", "tester", { ...uv, feedback: feedback && `\n${feedback}\n` }, (p, before) => p.startsWith("test/") && !before.has(p));
        if (s.bad.length) { restore(pre, c.work, s.bad, []); feedback = `You changed files you may not touch: ${s.bad.join(", ")}. Only add ${u.testFile}.`; continue; }
        const t = runTests(c.work);
        const fresh = t.failed.filter((n) => !known.has(n) && !isE2e(n)); // acceptance tests are expected to be failing: they prove nothing about this unit
        const broke = [...known].filter((n) => !t.passed.includes(n));
        if (fresh.length && !broke.length) { red = true; u.status = undefined; audit(c, { step: "red", unit: u.id, failing: fresh }); }
        else feedback = broke.length ? `Existing tests broke: ${broke.join(", ")}.` : "None of your new tests failed. They must fail now because the feature is missing.";
      }
      if (!red) { u.status = "failed"; return finish(c, "escalated", `unit ${u.id}: could not write failing tests`); }

      // green: code only; all tests must pass, test files untouched (enforced by the phase guard)
      let green = false;
      feedback = "";
      for (let attempt = 1; attempt <= maxRetries && !green; attempt++) {
        if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
        const pre = resolve(runDir, `pre-${u.id}-code`);
        saveCopy(c.work, pre);
        const s = step(c, kind, "unit-code", "coder", { ...uv, feedback: feedback && `\n${feedback}\n` });
        if (s.bad.length) { restore(pre, c.work, s.bad, []); feedback = `You changed test files (${s.bad.join(", ")}). Fix the code, never the tests.`; continue; }
        const t = runTests(c.work);
        if (!t.failed.filter((n) => !isE2e(n)).length) { green = true; t.passed.forEach((n) => known.add(n)); audit(c, { step: "green", unit: u.id, passed: t.passed.length }); }
        else feedback = `These tests still fail: ${t.failed.filter((n) => !isE2e(n)).join(", ")}.\n${t.raw.slice(-1200)}`;
      }
      if (!green) { u.status = "failed"; return finish(c, "escalated", `unit ${u.id}: tests still failing after ${maxRetries} attempts`); }
      u.status = "done";
    }

    return finishUp();
  } catch (e) {
    if (e instanceof ProviderError) return finish(c, "escalated", e.message);
    throw e;
  }
}
