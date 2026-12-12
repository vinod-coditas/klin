import { mkdirSync, writeFileSync } from "node:fs";
import { logsRoot } from "./logs.ts";
import { basename, resolve } from "node:path";
import { route } from "./router.ts";
import { routerGate } from "./gate.ts";
import { ALL, checkGate, describeFailed, fillBaseline, originalCopy, projectChecks, runChecks, validChecks } from "./checks.ts";
import { prepareApp, realOps } from "./appdetect.ts";
import { isTestPath } from "./guard.ts";
import { stackVars, writePrep } from "./workspace.ts";
import { GitError, prepareRepo, shipRun } from "./gitops.ts";
import type { GitOpts, Repo, Shipped } from "./gitops.ts";
import type { Task } from "./router.ts";
import { loadModels } from "./models.ts";
import { blocking, formatFindings, runReview } from "./review.ts";
import { newFixState, canPatch, recordPatch, onVerifyFailed, regressionDiff } from "./fix.ts";
import type { FixState, Hypothesis, Diff } from "./fix.ts";
import { prepareWorkdir } from "./sandbox.ts";
import { baseline, lastRaw, runTests, TEST_ERROR } from "./tests.ts";
import { emptyUsage, totalTokens, ProviderError } from "./agent.ts";
import type { Usage } from "./agent.ts";
import { snapshotFiles, changedPaths, restore } from "./files.ts";
import { analyze, setup, sonarUp } from "./sonar.ts";
import { writeMeta } from "./pr.ts";
import { loadPractices } from "./practices.ts";
import { loadLessons, recordLessons } from "./lessons.ts";
import { knowledge } from "./codekb.ts";
import { audit, overBudget, readJson, saveCopy, spent, step as rtStep } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";

export interface FixResult {
  git?: Shipped; // the factory's commit and where it was pushed (only with --commit / --push)
  status: "fixed" | "escalated" | "needs-human";
  reason?: string;
  runDir: string;
  workDir?: string;
  sonar?: "checked" | "skipped"; // skipped = SonarQube unavailable, so the Sonar part of the gate did not run
  cycles: number;
  hypotheses: Hypothesis[];
  diff?: Diff;
  changed: string[]; // files changed by the final patch
  seconds: number;
  usage: Usage; // all agent calls in this run, from OpenCode step_finish events
  usageByAgent: Record<string, Usage>;
}

interface Ctx extends BaseCtx { state: FixState }

const step = (c: Ctx, phase: string, agent: string, vars: Record<string, string>, extraAllowed?: (p: string, before: Map<string, string>) => boolean) =>
  rtStep(c, "fix", phase, agent, vars, extraAllowed);

export async function runFix(opts: { src: string; task: Task; auto?: boolean; git?: GitOpts; modelsPath?: string; runRoot?: string }): Promise<FixResult> {
  const t0 = Date.now();
  const models = loadModels(opts.modelsPath);
  const runDir = resolve(opts.runRoot ?? logsRoot(), `fix-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  writeMeta(runDir, { kind: "fix", src: resolve(opts.src), task: opts.task, git: opts.git });
  let sonarStatus: FixResult["sonar"] = "skipped"; // declared before finish(): the router path calls finish() early
  const finish = (c: Ctx | undefined, status: FixResult["status"], reason: string | undefined, extra: Partial<FixResult> = {}): FixResult => {
    const res: FixResult = {
      status, reason, runDir, workDir: c?.work, sonar: sonarStatus, cycles: c?.state.cycles ?? 0, hypotheses: c?.state.hypotheses ?? [], changed: [],
      seconds: (Date.now() - t0) / 1000, usage: c ? spent(c) : emptyUsage(), usageByAgent: c?.usage ?? {}, ...extra,
    };
    writeFileSync(resolve(runDir, "result.json"), JSON.stringify(res, null, 2));
    if (c) writeFileSync(resolve(runDir, "state.json"), JSON.stringify(c.state, null, 2));
    if (c) recordLessons(opts.src, runDir);
    return res;
  };

  const rg = await routerGate("fix", route(opts.task), opts.auto ?? false); // confirm in a terminal when the router is unsure or disagrees
  if (!rg.ok) return finish(undefined, "needs-human", rg.reason);

  const c: Ctx = { work: prepareWorkdir(opts.src, runDir), runDir, models, state: newFixState(models.limits.maxCycles), task: opts.task, usage: {}, practices: loadPractices(opts.src) + loadLessons(opts.src) };
  if (rg.note) audit(c, { step: "router", note: rg.note });
  try {
  const { maxRetries } = models.limits;
  let repo: Repo | undefined;
  if (opts.git?.commit || opts.git?.push) {
    try { repo = prepareRepo(c.work, runDir, { resuming: false, branch: opts.git.branch }); audit(c, { step: "git", branch: repo.branch }); }
    catch (e) { if (e instanceof GitError) return finish(c, "needs-human", e.message); throw e; }
  }
  const shipFix = async (r: FixResult): Promise<FixResult> => { // one commit for the verified fix, then the approved push
    if (!repo) return r;
    const s = await shipRun(c, repo, opts.git!, opts.auto ?? false, `fix: ${opts.task.title.slice(0, 100)}\n\nFactory-Run: ${basename(runDir)}`, []);
    r.git = { commits: s.commits, pushed: s.pushed };
    if (s.stop) { r.status = "needs-human"; r.reason = s.stop; }
    writeFileSync(resolve(runDir, "result.json"), JSON.stringify(r, null, 2));
    return r;
  };
  writePrep(c.work);
  const vars = { title: opts.task.title, body: opts.task.body ?? "", profile: knowledge(c.work), ...stackVars(c.work) };

  // Project checks (type check, lint, build, start): installed once, recorded before any change, so only what the fix breaks is blamed on it.
  if (opts.task.checks !== undefined && !validChecks(opts.task.checks)) return finish(c, "needs-human", 'task.json "checks" must look like {"install"?, "typecheck"?, "lint"?, "build"?: "<command>", "run"?: {"command", "url": "http://localhost:<port>"}}');
  const pa = prepareApp(opts.task, c.work, { resuming: false, ops: realOps(c, vars.profile), log: (e) => audit(c, e) }); // install + find out how to start it, before any baseline
  if (pa.error) return finish(c, "needs-human", pa.error);
  const pc = projectChecks(c.work, opts.task);
  const baseChecks: import("./checks.ts").CheckResult[] = []; // filled lazily: a check that fails after the patch is run on the untouched original
  audit(c, { step: "checks-baseline", configured: Object.keys(pc).filter((k) => k !== "install"), when: "lazy: a failing check is compared with the original" });

  // 1. baseline
  c.state.baseline = baseline(c.work);
  if (c.state.baseline.failed.includes(TEST_ERROR)) return finish(c, "needs-human", `the project's tests could not run in the sandbox (the shared packages did not build, the test database did not start, or the test runner crashed): ${lastRaw.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-400)}`);
  audit(c, { step: "baseline", passed: c.state.baseline.passed.length, failed: c.state.baseline.failed, flaky: c.state.baseline.flaky });

  // Sonar baseline (optional: if SonarQube is down the gate is skipped and the result says so)
  const sonarKey = `fix-${runDir.split(/[\\/]/).pop()}`;
  let sonarCfg: Awaited<ReturnType<typeof setup>> | undefined;
  if (await sonarUp()) {
    try {
      sonarCfg = await setup();
      c.state.baseline.sonarIssues = (await analyze(c.work, sonarKey, sonarCfg)).map((i) => i.key);
      audit(c, { step: "sonar-baseline", issues: c.state.baseline.sonarIssues.length });
    } catch (e) {
      sonarCfg = undefined;
      audit(c, { step: "sonar-baseline", skipped: String((e as Error).message).slice(0, 300) });
    }
  } else audit(c, { step: "sonar-baseline", skipped: "SonarQube not UP" });
  sonarStatus = sonarCfg ? "checked" : "skipped";

  // 2. reproduce: a new failing test, added without touching existing files
  let feedback = "";
  for (let attempt = 1; attempt <= maxRetries && !c.state.failingTest; attempt++) {
    if (overBudget(c)) return finish(c, "escalated", `token budget exceeded while reproducing (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
    const preRepro = resolve(runDir, "pre-repro");
    saveCopy(c.work, preRepro);
    const s = step(c, "reproduce", "tester", { ...vars, feedback }, (p, before) => isTestPath(p) && !before.has(p));
    if (s.bad.length) {
      restore(preRepro, c.work, s.bad, []);
      feedback = `Your last attempt changed files you may not touch: ${s.bad.join(", ")}. Only add one new test file ${stackVars(c.work).testPlace}.`;
      continue;
    }
    const t = runTests(c.work);
    const fresh = t.failed.filter((n) => !c.state.baseline!.failed.includes(n) && !c.state.baseline!.flaky.includes(n));
    const regress = c.state.baseline!.passed.filter((n) => !t.passed.includes(n));
    if (fresh.length && !regress.length) c.state.failingTest = { id: fresh[0], output: t.raw.slice(-1500) };
    else feedback = fresh.length ? `Existing tests broke: ${regress.join(", ")}.` : "No new test failed. Your test must fail because of the bug.";
  }
  if (!c.state.failingTest) return finish(c, "escalated", `could not produce a failing repro test after ${maxRetries} attempts`);
  const failingTest = c.state.failingTest.id;
  audit(c, { step: "reproduce", failingTest });

  // 3-6. hypothesize -> test -> patch -> verify, bounded by maxCycles
  const hFile = resolve(c.work, ".factory", "hypotheses.json");
  const preDir = resolve(runDir, "prepatch");
  while (c.state.cycles < c.state.maxCycles) {
    if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
    const rejected = c.state.hypotheses.filter((h) => h.status === "rejected");
    const rejectedText = rejected.map((h) => `- ${h.cause} (${h.evidence ?? "no evidence"})`).join("\n") || "none";
    const n = c.state.cycles + 1;

    step(c, "hypothesize", "planner", { ...vars, failingTest, failingOutput: c.state.failingTest.output, rejected: rejectedText });
    let fresh = readJson<Hypothesis[]>(hFile);
    if (!Array.isArray(fresh) || fresh.length < 1 || fresh.some((h) => !h.cause || !h.prediction)) {
      audit(c, { step: "hypothesize", invalid: true });
      c.state.cycles++;
      continue;
    }
    fresh = fresh.map((h, i) => ({ id: `c${n}h${i + 1}`, cause: h.cause, prediction: h.prediction, status: "open" as const }));
    writeFileSync(hFile, JSON.stringify(fresh, null, 2));

    step(c, "test-hypotheses", "scout", { failingTest });
    const tested = readJson<Hypothesis[]>(hFile) ?? [];
    const merged = fresh.map((h, i) => ({ ...h, status: tested[i]?.status ?? "open", evidence: tested[i]?.evidence }));
    c.state.hypotheses.push(...merged.map((h) => ({ ...h }) as Hypothesis));
    const confirmed = merged.filter((h) => h.status === "confirmed");
    for (const h of c.state.hypotheses) if (h.status === "open") h.status = "rejected"; // untested leftovers are not causes
    audit(c, { step: "test-hypotheses", confirmed: confirmed.map((h) => h.id), statuses: merged.map((h) => h.status) });
    if (confirmed.length !== 1) { c.state.cycles++; continue; }
    // only the confirmed one stays confirmed in state
    for (const h of c.state.hypotheses) if (h.status === "rejected" && h.id === confirmed[0].id) h.status = "confirmed";

    const gate = canPatch(c.state);
    if (!gate.ok) { audit(c, { step: "patch", refused: gate.reason }); c.state.cycles++; continue; }

    saveCopy(c.work, preDir);
    const h = confirmed[0];
    const p = step(c, "patch", "coder", { hypothesisId: h.id, cause: h.cause, evidence: h.evidence ?? "", failingTest });
    recordPatch(c.state);

    // verify = full tests + Sonar + regression diff against the recorded baseline (rerun after every review rework)
    const verify = async () => {
      const after = runTests(c.work);
      let afterSonar: { key: string; rule: string; where: string; message: string }[] = [];
      if (sonarCfg) afterSonar = await analyze(c.work, sonarKey, sonarCfg);
      const afterSnap = { passed: after.passed, failed: after.failed, flaky: c.state.baseline!.flaky, sonarIssues: afterSonar.map((i) => i.key) };
      const diff = regressionDiff(c.state.baseline!, afterSnap, failingTest);
      const newSonar = afterSonar.filter((i) => diff.newSonarIssues.includes(i.key)).map((i) => `${i.rule} ${i.where} ${i.message}`);
      let checkFail = "";
      if (diff.ok) { // only worth the time once the tests say the fix works
        const now = runChecks(c.work, pc, ALL);
        if (fillBaseline(baseChecks, now, pc, () => originalCopy(opts.src, c.runDir))) audit(c, { step: "checks-baseline", compared: baseChecks.map((r) => ({ name: r.name, ok: r.ok })) });
        const g = checkGate(baseChecks, now);
        audit(c, { step: "checks", results: now.map((r) => ({ name: r.name, ok: r.ok, seconds: r.seconds })), failed: g.failed.map((r) => r.name), alreadyFailing: g.preexisting.map((r) => r.name) });
        checkFail = g.failed.length ? describeFailed(g.failed) : "";
      }
      return { diff, newSonar, checkFail };
    };
    let v: Awaited<ReturnType<typeof verify>>;
    try { v = await verify(); } catch (e) {
      // fail closed: an unverifiable fix is escalated to a human, not passed
      audit(c, { step: "sonar-verify", error: String((e as Error).message).slice(0, 300) });
      return finish(c, "escalated", `Sonar gate could not run after the patch: ${String((e as Error).message).slice(0, 200)}`, { changed: p.changed });
    }
    const { diff, newSonar } = v;
    audit(c, { step: "regression-diff", ...diff, newSonar, patchViolations: p.bad });
    if (diff.ok && !p.bad.length && !v.checkFail) {
      // code review: findings decide. Blocker/major go back to the coder with tests locked; the whole verification reruns after each rework.
      for (let round = 1; ; round++) {
        if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`, { changed: p.changed });
        const rv = runReview(c, "fix", { src: opts.src, vars, maxAttempts: maxRetries });
        if (!rv.parsed) return finish(c, "escalated", `reviewer produced no valid review after ${maxRetries} attempts`, { changed: p.changed });
        const must = blocking(rv.findings);
        audit(c, { step: "review", round, findings: rv.findings.length, blocking: must.length, items: rv.findings.map((f) => `${f.severity}/${f.category}: ${f.message.slice(0, 120)}`) });
        if (!must.length) return shipFix(finish(c, "fixed", undefined, { diff, changed: p.changed }));
        if (round > models.limits.maxCycles) return finish(c, "escalated", `review still has ${must.length} blocking finding(s) after ${models.limits.maxCycles} rework round(s): ${must.map((f) => f.message.slice(0, 80)).join(" | ")}`, { changed: p.changed });
        const pre = resolve(runDir, `pre-review-fix-${round}`);
        saveCopy(c.work, pre);
        const rs = step(c, "review-fix", "coder", { ...vars, findings: formatFindings(must) });
        if (rs.bad.length) { restore(pre, c.work, rs.bad, []); return finish(c, "escalated", `review rework changed test files (${rs.bad.join(", ")}); rolled back`, { changed: p.changed }); }
        let again: Awaited<ReturnType<typeof verify>>;
        try { again = await verify(); } catch (e) { return finish(c, "escalated", `Sonar gate could not run after review rework: ${String((e as Error).message).slice(0, 200)}`, { changed: p.changed }); }
        audit(c, { step: "regression-diff", afterReview: round, ...again.diff, newSonar: again.newSonar });
        if (!again.diff.ok || again.newSonar.length || again.checkFail) return finish(c, "escalated", `after review rework: ${again.checkFail ? "project checks failed " : ""}${again.diff.newlyFailing.length ? "newly failing: " + again.diff.newlyFailing.join(", ") : again.diff.reproPasses ? "" : "repro no longer passes"} ${again.newSonar.length ? "new Sonar issues" : ""}`.trim(), { changed: p.changed });
        Object.assign(diff, again.diff);
      }
    }
    if (newSonar.length) c.state.hypotheses.find((x) => x.id === h.id)!.evidence += `\nsonar: ${newSonar.join("; ")}`;
    onVerifyFailed(c.state, p.bad.length ? `patch touched forbidden files: ${p.bad.join(", ")}` : v.checkFail ? `project checks failed after the patch:\n${v.checkFail}` : `newly failing: ${diff.newlyFailing.join(", ") || "none"}; repro passes: ${diff.reproPasses}`);
    restore(preDir, c.work, p.changed.filter((f) => !isTestPath(f)), []);
  }
  return finish(c, "escalated", `no verified fix after ${c.state.cycles} cycles; rejected: ${c.state.hypotheses.map((h) => h.cause).join(" | ")}`);
  } catch (e) {
    if (e instanceof ProviderError) return finish(c, "escalated", e.message);
    throw e;
  }
}
