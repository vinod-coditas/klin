import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { route, approvals } from "./router.ts";
import type { Task } from "./router.ts";
import { loadModels } from "./models.ts";
import { prepareWorkdir } from "./sandbox.ts";
import { baseline, runTests } from "./tests.ts";
import { addUsage, emptyUsage, totalTokens, ProviderError } from "./agent.ts";
import type { Usage } from "./agent.ts";
import { restore } from "./files.ts";
import { analyze, setup as sonarSetup, sonarUp } from "./sonar.ts";
import { ask } from "./human.ts";
import { reviewGate, routerGate } from "./gate.ts";
import { writeMeta } from "./pr.ts";
import { loadPractices } from "./practices.ts";
import { loadLessons, recordLessons } from "./lessons.ts";
import { knowledge } from "./codekb.ts";
import { blocking, formatFindings, runReview } from "./review.ts";
import type { Snapshot } from "./fix.ts";
import { audit, overBudget, readJson, recordReview, saveCopy, sonarStart, spent, step } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";

export interface Unit { id: string; title: string; acceptance: string[]; testFile: string; dependsOn?: string[]; status?: "done" | "failed" }

// A plan is valid when every unit is complete and `dependsOn` only names EARLIER units (so the build order is always executable).
export function validPlan(p: unknown, maxUnits: number): p is Unit[] {
  if (!Array.isArray(p) || p.length < 1 || p.length > maxUnits) return false;
  const seen = new Set<string>();
  for (const u of p as Unit[]) {
    if (!u.id || !u.title || !Array.isArray(u.acceptance) || !u.acceptance.length || !/^test\/[\w.-]+\.test\.ts$/.test(u.testFile ?? "")) return false;
    if (u.dependsOn !== undefined && (!Array.isArray(u.dependsOn) || u.dependsOn.some((d) => !seen.has(d)))) return false;
    if (seen.has(u.id)) return false;
    seen.add(u.id);
  }
  return true;
}

// Acceptance criteria from a spec written in the usual shape: a heading or label, then numbered or bulleted lines.
export function criteriaFrom(spec: string): string[] {
  const m = /^(?:#{1,4}\s*|[-*]\s*)?\**Acceptance criteria\**:?\s*$([\s\S]*?)(?=^(?:#{1,4}\s|[-*]?\s*\**(?:Out of scope|Assumptions)\b)|(?![\s\S]))/im.exec(spec);
  return (m?.[1] ?? "").split("\n").map((l) => /^\s*(?:\d+[.)]|[-*])\s+(.+)$/.exec(l)?.[1]?.trim()).filter((x): x is string => !!x);
}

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

type BuildOpts = { task: Task; auto?: boolean; modelsPath?: string; runRoot?: string; resume?: string }; // resume = a run folder to continue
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
  const resuming = opts.resume !== undefined;
  const runDir = resuming ? resolve(opts.resume!) : resolve(opts.runRoot ?? ".factory/runs", `${kind}-${Date.now()}`);
  if (resuming && !existsSync(resolve(runDir, "work"))) throw new Error(`nothing to resume: ${runDir} has no work folder`);
  mkdirSync(runDir, { recursive: true });
  let src = opts.src ?? "";
  if (kind === "new-project" && resuming) src = resolve(runDir, "scaffold");
  else if (kind === "new-project") { // start from a copy of the scaffold, so "what changed" is everything the agents built on top of it
    src = resolve(runDir, "scaffold");
    cpSync(resolve(opts.template ?? SCAFFOLD), src, { recursive: true });
  }
  if (!resuming) writeMeta(runDir, { kind, src: resolve(src), task: opts.task });
  // Resume: what an earlier attempt of this run already finished, read from its own audit log (agents are never re-run for it).
  const prior: Record<string, any>[] = resuming && existsSync(resolve(runDir, "audit.jsonl"))
    ? readFileSync(resolve(runDir, "audit.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
    : [];
  const did = (name: string, unit?: string) => prior.some((s) => s.step === name && (unit === undefined || s.unit === unit));
  const approvedBefore = (name: string) => prior.some((s) => s.step === name && s.approved === true);
  let sonar: FeatureResult["sonar"] = "skipped";
  let units: Unit[] = [];
  let newTests: string[] = [];
  const finish = (c: BaseCtx | undefined, status: FeatureResult["status"], reason?: string): FeatureResult => {
    const res: FeatureResult = {
      status, reason, runDir, workDir: c?.work, sonar, units, changed: [], newTests, seconds: (Date.now() - t0) / 1000,
      usage: c ? spent(c) : emptyUsage(), usageByAgent: c?.usage ?? {},
    };
    writeFileSync(resolve(runDir, "result.json"), JSON.stringify(res, null, 2));
    if (kind !== "new-project") recordLessons(src, runDir);
    return res;
  };

  const rt = route(opts.task);
  const rg = await routerGate(kind, rt, auto); // the operator picked the workflow: confirm in a terminal when the router is unsure or disagrees
  if (!rg.ok) return finish(undefined, "needs-human", rg.reason);
  const gates = approvals(kind, kind === "new-project" ? "L" : rt.size);
  const maxUnits = kind === "new-project" ? 6 : 4;
  const isE2e = (name: string) => kind === "new-project" && name.startsWith(E2E_PREFIX);

  const c: BaseCtx = { work: resuming ? resolve(runDir, "work") : prepareWorkdir(src, runDir), runDir, models, task: opts.task, usage: {}, practices: kind === "new-project" ? "" : loadPractices(src) + loadLessons(src) };
  if (rg.note) audit(c, { step: "router", note: rg.note });
  const overBy = (): string | undefined => overBudget(c) ? `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})` : undefined;
  const revise = (what: string, fb: string) => `\n\nThe reviewer did not approve your previous ${what}. Revise it to address this feedback and write the file again:\n${fb}\n`;
  try {
    const { maxRetries } = models.limits;
    const vars = { title: opts.task.title, body: opts.task.body ?? "", profile: knowledge(c.work) };
    // On resume the baseline comes from the file saved at the start of the run: the working copy has changed since.
    const baseFile = resolve(runDir, "baseline.json");
    const saved = resuming ? readJson<Snapshot>(baseFile) : undefined;
    if (resuming && !saved) throw new Error(`cannot resume: ${baseFile} is missing (the run stopped before its baseline was recorded; start a new run)`);
    const base = saved ?? baseline(c.work);
    if (!resuming) audit(c, { step: "baseline", passed: base.passed.length, failed: base.failed, flaky: base.flaky });
    if (base.failed.length) return finish(c, "needs-human", `baseline is not green (${base.failed.length} failing); a feature needs a clean start`);
    const sonarKey = `${kind}-${runDir.split(/[\\/]/).pop()}`;
    const sonarCfg = resuming ? ((await sonarUp()) ? await sonarSetup().catch(() => undefined) : undefined) : await sonarStart(c, sonarKey, base);
    sonar = sonarCfg ? "checked" : "skipped";
    if (!resuming) writeFileSync(baseFile, JSON.stringify(base, null, 2));
    if (resuming) {
      for (const s of prior) if (s.agent && s.usage) c.usage[s.agent] = addUsage(c.usage[s.agent] ?? emptyUsage(), s.usage); // earlier spend counts against the budget
      audit(c, { step: "resume", skipping: [...new Set(prior.map((s) => s.step))].filter((x) => ["spec", "approve-spec", "approve-architecture", "e2e-red", "plan", "approve-plan", "red", "green", "chore-green"].includes(x)) });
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
      const planDone = resuming && did("chore-plan") && existsSync(resolve(c.work, ".factory", "chore-plan.md")) && (!gates.includes("plan") || approvedBefore("approve-plan"));
      if (!planDone) step(c, kind, "chore-plan", "planner", { ...vars });
      const readPlan = () => { try { return readFileSync(resolve(c.work, ".factory", "chore-plan.md"), "utf8"); } catch { return ""; } };
      let plan = readPlan();
      if (!plan.trim()) return finish(c, "escalated", "chore plan step produced no .factory/chore-plan.md");
      const notChore = (p: string) => /^\s*NOT A CHORE:/im.test(p) ? `planner says this changes behaviour, so it is not a chore: ${p.split("\n").find((l) => /NOT A CHORE:/i.test(l))}` : undefined;
      const nc = notChore(plan);
      if (nc) return finish(c, "needs-human", nc);
      if (gates.includes("plan") && !planDone) {
        const stop = await reviewGate({
          auto, name: "plan", read: () => plan,
          redo: (fb) => { const o = overBy(); if (o) return o; step(c, kind, "chore-plan", "planner", { ...vars, feedback: revise("chore plan", fb) }); plan = readPlan(); return plan.trim() ? notChore(plan) : "chore plan revision produced no .factory/chore-plan.md"; },
          record: (g, shown, revision) => { audit(c, { step: "approve-plan", ...g, revision }); recordReview(c, "chore-plan", shown, g); },
        });
        if (stop) return finish(c, "needs-human", stop);
      }
      let fb = "";
      let ok = resuming && did("chore-green");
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
    const specDone = resuming && did("spec") && existsSync(resolve(c.work, ".factory", "spec.md"));
    for (let round = 1; round <= 2 && !specDone; round++) {
      step(c, kind, "spec", "spec", { ...vars, answers: answers || "(none yet)" });
      const qs = (readJson<string[]>(resolve(c.work, ".factory", "questions.json")) ?? []).filter((q) => typeof q === "string");
      if (!qs.length || round === 2) break;
      const a = await ask(auto, qs);
      audit(c, { step: "questions", questions: qs, answers: a.answers, mode: a.mode });
      if (!a.answers) return finish(c, "needs-human", "agent has blocking questions and no human is available");
      answers = qs.map((q, i) => `Q: ${q}\nA: ${a.answers![i]}`).join("\n");
    }
    const readSpec = () => { try { return readFileSync(resolve(c.work, ".factory", "spec.md"), "utf8"); } catch { return ""; } };
    let specText = readSpec();
    if (!specText.trim()) return finish(c, "escalated", "spec step produced no .factory/spec.md");
    if (gates.includes("prd") && !approvedBefore("approve-spec")) {
      const stop = await reviewGate({
        auto, name: "spec", read: () => specText,
        redo: (fb) => { const o = overBy(); if (o) return o; step(c, kind, "spec", "spec", { ...vars, answers: `${answers || "(none yet)"}${revise("spec", fb)}` }); specText = readSpec(); return specText.trim() ? undefined : "spec revision produced no .factory/spec.md"; },
        record: (g, shown, revision) => { audit(c, { step: "approve-spec", ...g, revision }); recordReview(c, "spec", shown, g); },
      });
      if (stop) return finish(c, "needs-human", stop);
    }

    // 1b. new project only: architecture (approved at the same gate level as the PRD), then acceptance tests that must fail first
    const pending = new Set<string>(); // acceptance tests that are expected to fail until the units are done
    if (kind === "new-project") {
      const archFile = resolve(c.work, ".factory", "architecture.md");
      const archDone = resuming && did("architecture") && existsSync(archFile);
      if (!archDone) step(c, kind, "architecture", "planner", { ...vars });
      const readArch = () => { try { return readFileSync(archFile, "utf8"); } catch { return ""; } };
      let arch = readArch();
      if (!arch.trim()) return finish(c, "escalated", "architecture step produced no .factory/architecture.md");
      if (gates.includes("prd") && !approvedBefore("approve-architecture")) {
        const stop = await reviewGate({
          auto, name: "architecture", read: () => arch,
          redo: (fb) => { const o = overBy(); if (o) return o; step(c, kind, "architecture", "planner", { ...vars, feedback: revise("architecture", fb) }); arch = readArch(); return arch.trim() ? undefined : "architecture revision produced no .factory/architecture.md"; },
          record: (g, shown, revision) => { audit(c, { step: "approve-architecture", ...g, revision }); recordReview(c, "architecture", shown, g); },
        });
        if (stop) return finish(c, "needs-human", stop);
      }
      if (resuming) for (const s of prior.filter((x) => x.step === "e2e-red")) (s.failing as string[]).forEach((n) => pending.add(n));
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
    let via = "planner";
    if (resuming && did("plan")) { const p = readJson<Unit[]>(resolve(c.work, ".factory", "plan.json")); if (validPlan(p, maxUnits)) { units = p; via = "earlier attempt of this run"; } }
    // adaptive depth: a small feature whose spec already lists its criteria needs no planner call; one unit carries them all
    if (kind === "feature" && rt.size === "S") {
      const crit = criteriaFrom(specText);
      if (crit.length >= 1 && crit.length <= 8) { units = [{ id: "u1", title: opts.task.title.slice(0, 80), acceptance: crit, testFile: "test/u1.test.ts" }]; via = "spec (small task: planner skipped)"; }
    }
    const planLoop = () => {
      for (let attempt = 1; attempt <= maxRetries && !units.length; attempt++) {
        step(c, kind, "plan", "planner", { ...vars, feedback });
        const p = readJson<Unit[]>(resolve(c.work, ".factory", "plan.json"));
        const ok = validPlan(p, maxUnits);
        if (ok) units = p!; else feedback = `Your last plan.json was missing or invalid. Write a JSON array of 1-${maxUnits} units with id, title, acceptance[] and testFile (test/<id>.test.ts).`;
      }
    };
    planLoop();
    if (!units.length) return finish(c, "escalated", "could not produce a valid unit plan");
    audit(c, { step: "plan", units: units.map((u) => u.id), via });
    if (gates.includes("plan") && !approvedBefore("approve-plan")) {
      const planText = () => units.map((u) => `${u.id}: ${u.title}${u.dependsOn?.length ? ` (after ${u.dependsOn.join(", ")})` : ""}\n   ${u.acceptance.join("\n   ")}`).join("\n");
      const stop = await reviewGate({
        auto, name: "plan", read: planText,
        redo: (fb) => {
          const o = overBy(); if (o) return o;
          units = []; feedback = revise("plan.json", fb); planLoop();
          if (!units.length) return "plan revision produced no valid unit plan";
          audit(c, { step: "plan", units: units.map((u) => u.id), via: "revision after feedback" });
        },
        record: (g, shown, revision) => { audit(c, { step: "approve-plan", ...g, revision }); recordReview(c, "plan", shown, g); },
      });
      if (stop) return finish(c, "needs-human", stop);
    }

    // 3. each unit: red then green
    const known = new Set(base.passed);
    if (resuming) runTests(c.work).passed.forEach((n) => known.add(n)); // what passes now, after the units already finished
    for (const u of units) {
      if (resuming && did("green", u.id)) { u.status = "done"; continue; }
      const uv = { profile: vars.profile, unitId: u.id, unitTitle: u.title, acceptance: u.acceptance.map((a) => `- ${a}`).join("\n"), testFile: u.testFile };
      // red: new test file only; its tests must fail, and nothing that passed may break
      let red = resuming && did("red", u.id);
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
        if (!t.failed.filter((n) => !isE2e(n)).length) { green = true; t.passed.forEach((n) => known.add(n)); audit(c, { step: "green", unit: u.id, passed: t.passed.length, files: s.changed }); }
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
