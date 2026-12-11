import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

// Feature = spec -> plan -> per unit (tests first, must fail; then code, must pass) -> full regression + Sonar.
// The orchestrator checks every claim itself (red before green, tests untouched by the coder); agents never grade themselves.
export async function runFeature(opts: { src: string; task: Task; auto?: boolean; modelsPath?: string; runRoot?: string }): Promise<FeatureResult> {
  const t0 = Date.now();
  const auto = opts.auto ?? false;
  const models = loadModels(opts.modelsPath);
  const runDir = resolve(opts.runRoot ?? ".factory/runs", `feature-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  writeMeta(runDir, { kind: "feature", src: resolve(opts.src), task: opts.task });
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
  if (rt.type !== "feature") return finish(undefined, "needs-human", `router: type=${rt.type} (${rt.reasons.join(", ")})`);
  const gates = approvals(rt.type, rt.size);

  const c: BaseCtx = { work: prepareWorkdir(opts.src, runDir), runDir, models, task: opts.task, usage: {} };
  try {
    const { maxRetries } = models.limits;
    const vars = { title: opts.task.title, body: opts.task.body ?? "", profile: profile(c.work) };
    const base = baseline(c.work);
    audit(c, { step: "baseline", passed: base.passed.length, failed: base.failed, flaky: base.flaky });
    if (base.failed.length) return finish(c, "needs-human", `baseline is not green (${base.failed.length} failing); a feature needs a clean start`);
    const sonarKey = `feature-${runDir.split(/[\\/]/).pop()}`;
    const sonarCfg = await sonarStart(c, sonarKey, base);
    sonar = sonarCfg ? "checked" : "skipped";

    // 1. spec, with questions to the human (CLI) when something blocks
    let answers = "";
    for (let round = 1; round <= 2; round++) {
      step(c, "feature", "spec", "spec", { ...vars, answers: answers || "(none yet)" });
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

    // 2. plan into units
    let feedback = "";
    for (let attempt = 1; attempt <= maxRetries && !units.length; attempt++) {
      step(c, "feature", "plan", "planner", { ...vars, feedback });
      const p = readJson<Unit[]>(resolve(c.work, ".factory", "plan.json"));
      const ok = Array.isArray(p) && p.length >= 1 && p.length <= 4 && p.every((u) => u.id && u.title && Array.isArray(u.acceptance) && u.acceptance.length && /^test\/[\w.-]+\.test\.ts$/.test(u.testFile ?? ""));
      if (ok) units = p!; else feedback = "Your last plan.json was missing or invalid. Write a JSON array of 1-4 units with id, title, acceptance[] and testFile (test/<id>.test.ts).";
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
        const s = step(c, "feature", "unit-test", "tester", { ...uv, feedback: feedback && `\n${feedback}\n` }, (p, before) => p.startsWith("test/") && !before.has(p));
        if (s.bad.length) { restore(pre, c.work, s.bad, []); feedback = `You changed files you may not touch: ${s.bad.join(", ")}. Only add ${u.testFile}.`; continue; }
        const t = runTests(c.work);
        const fresh = t.failed.filter((n) => !known.has(n));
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
        const s = step(c, "feature", "unit-code", "coder", { ...uv, feedback: feedback && `\n${feedback}\n` });
        if (s.bad.length) { restore(pre, c.work, s.bad, []); feedback = `You changed test files (${s.bad.join(", ")}). Fix the code, never the tests.`; continue; }
        const t = runTests(c.work);
        if (!t.failed.length) { green = true; t.passed.forEach((n) => known.add(n)); audit(c, { step: "green", unit: u.id, passed: t.passed.length }); }
        else feedback = `These tests still fail: ${t.failed.join(", ")}.\n${t.raw.slice(-1200)}`;
      }
      if (!green) { u.status = "failed"; return finish(c, "escalated", `unit ${u.id}: tests still failing after ${maxRetries} attempts`); }
      u.status = "done";
    }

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
    const failed = await gate();
    if (failed) return finish(c, "escalated", failed);

    // 5. code review: findings decide, not the reviewer's own verdict. Blocker/major findings go back to the coder (tests locked).
    const maxRounds = models.limits.maxCycles;
    for (let round = 1; ; round++) {
      if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
      const rv = runReview(c, "feature", { src: opts.src, vars, maxAttempts: maxRetries });
      if (!rv.parsed) return finish(c, "escalated", `reviewer produced no valid review after ${maxRetries} attempts`);
      const must = blocking(rv.findings);
      audit(c, { step: "review", round, findings: rv.findings.length, blocking: must.length, items: rv.findings.map((f) => `${f.severity}/${f.category}: ${f.message.slice(0, 120)}`) });
      if (!must.length) break;
      if (round > maxRounds) return finish(c, "escalated", `review still has ${must.length} blocking finding(s) after ${maxRounds} rework round(s): ${must.map((f) => f.message.slice(0, 80)).join(" | ")}`);
      const pre = resolve(runDir, `pre-review-fix-${round}`);
      saveCopy(c.work, pre);
      const s = step(c, "feature", "review-fix", "coder", { ...vars, findings: formatFindings(must) });
      if (s.bad.length) { restore(pre, c.work, s.bad, []); return finish(c, "escalated", `review rework changed test files (${s.bad.join(", ")}); rolled back`); }
      const again = await gate();
      if (again) return finish(c, "escalated", `after review rework: ${again}`);
    }
    return finish(c, "done");
  } catch (e) {
    if (e instanceof ProviderError) return finish(c, "escalated", e.message);
    throw e;
  }
}
