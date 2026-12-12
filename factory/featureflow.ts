import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { logsRoot } from "./logs.ts";
import { basename, resolve } from "node:path";
import { route, approvals } from "./router.ts";
import type { Task } from "./router.ts";
import { loadModels } from "./models.ts";
import { ChangeRequested, dockerRun, prepareWorkdir } from "./sandbox.ts";
import { baseline, lastRaw, runTests, TEST_ERROR } from "./tests.ts";
import { addUsage, emptyUsage, totalTokens, ProviderError } from "./agent.ts";
import type { Usage } from "./agent.ts";
import { restore } from "./files.ts";
import { isTestFile, isTestPath } from "./guard.ts";
import { detectStack, stackVars, writePrep } from "./workspace.ts";
import { analyze, setup as sonarSetup, sonarUp } from "./sonar.ts";
import { ask, choose } from "./human.ts";
import { clearUrgent, pendingChanges, settle } from "./inbox.ts";
import type { Change } from "./inbox.ts";
import { deltaUnits, describeChange, rollbackTo, validChangePlan } from "./change.ts";
import type { ChangePlan } from "./change.ts";
import { reviewGate, routerGate } from "./gate.ts";
import { ALL, checkGate, describeFailed, FAST, fillBaseline, originalCopy, projectChecks, runChecks, validChecks } from "./checks.ts";
import type { CheckName, CheckResult } from "./checks.ts";
import { prepareApp, realOps } from "./appdetect.ts";
import { registerUi, UI_CONFIG, UI_ERROR, UI_SPECS, validUi, writeUiConfig } from "./uitest.ts";
import { commitAll, GitError, prepareRepo, shipRun } from "./gitops.ts";
import type { GitOpts, Repo, Shipped } from "./gitops.ts";
import { writeMeta } from "./pr.ts";
import { uiPackage } from "./stack.ts";
import { loadPractices } from "./practices.ts";
import { loadLessons, recordLessons } from "./lessons.ts";
import { knowledge } from "./codekb.ts";
import { blocking, formatFindings, runReview } from "./review.ts";
import type { Snapshot } from "./fix.ts";
import { audit, overBudget, readJson, recordReview, saveCopy, sonarStart, spent, step } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";

export interface Unit { id: string; title: string; acceptance: string[]; testFile: string; dependsOn?: string[]; rewrites?: string[]; ui?: boolean; status?: "done" | "failed" } // ui: behaviour a user sees in a browser, proved by a Playwright spec
// One applied change request, kept in changes.json so a resumed run rebuilds the same unit list and the same approved-obsolete tests.
interface AppliedChange { id: string; text: string; unitsAfter: Unit[]; obsolete: string[] }

// A plan is valid when every unit is complete and `dependsOn` only names EARLIER units (so the build order is always executable).
export function validPlan(p: unknown, maxUnits: number): p is Unit[] {
  if (!Array.isArray(p) || p.length < 1 || p.length > maxUnits) return false;
  const seen = new Set<string>();
  for (const u of p as Unit[]) {
    if (!u.id || !u.title || !Array.isArray(u.acceptance) || !u.acceptance.length || !isTestFile(u.testFile)) return false;
    if (u.ui !== undefined && typeof u.ui !== "boolean") return false;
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
  git?: Shipped; // commits made in the run's repo, and where they were pushed (only with --commit / --push)
  changed: string[];
  newTests: string[]; // tests added by the feature
  seconds: number;
  usage: Usage;
  usageByAgent: Record<string, Usage>;
}

type BuildOpts = { task: Task; auto?: boolean; git?: GitOpts; modelsPath?: string; runRoot?: string; resume?: string }; // resume = a run folder to continue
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
  const runDir = resuming ? resolve(opts.resume!) : resolve(opts.runRoot ?? logsRoot(), `${kind}-${Date.now()}`);
  if (resuming && !existsSync(resolve(runDir, "work"))) throw new Error(`nothing to resume: ${runDir} has no work folder`);
  mkdirSync(runDir, { recursive: true });
  let src = opts.src ?? "";
  if (kind === "new-project" && resuming) src = resolve(runDir, "scaffold");
  else if (kind === "new-project") { // start from a copy of the scaffold, so "what changed" is everything the agents built on top of it
    src = resolve(runDir, "scaffold");
    cpSync(resolve(opts.template ?? SCAFFOLD), src, { recursive: true });
  }
  if (!resuming) writeMeta(runDir, { kind, src: resolve(src), task: opts.task, git: opts.git });
  // Resume: what an earlier attempt of this run already finished, read from its own audit log (agents are never re-run for it).
  const prior: Record<string, any>[] = resuming && existsSync(resolve(runDir, "audit.jsonl"))
    ? readFileSync(resolve(runDir, "audit.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
    : [];
  const did = (name: string, unit?: string) => prior.some((s) => s.step === name && (unit === undefined || s.unit === unit));
  const approvedBefore = (name: string) => prior.some((s) => s.step === name && s.approved === true);
  let sonar: FeatureResult["sonar"] = "skipped";
  let units: Unit[] = [];
  let newTests: string[] = [];
  const task: Task = { ...opts.task }; // cumulative: applied change requests are appended to its body
  const obsolete = new Set<string>(); // tests a human approved as obsolete because of a change request
  let lastPre: string | undefined; // rollback copy of the step in flight; `amend --now` restores it
  const changesFile = resolve(runDir, "changes.json");
  const readAuditLog = (): Record<string, any>[] => existsSync(resolve(runDir, "audit.jsonl"))
    ? readFileSync(resolve(runDir, "audit.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
  const finish = (c: BaseCtx | undefined, status: FeatureResult["status"], reason?: string): FeatureResult => {
    const res: FeatureResult = {
      status, reason, runDir, workDir: c?.work, sonar, units, changed: [], newTests, seconds: (Date.now() - t0) / 1000,
      usage: c ? spent(c) : emptyUsage(), usageByAgent: c?.usage ?? {},
    };
    writeFileSync(resolve(runDir, "result.json"), JSON.stringify(res, null, 2));
    if (kind !== "new-project") recordLessons(src, runDir);
    return res;
  };

  const rt = route(task);
  const rg = await routerGate(kind, rt, auto); // the operator picked the workflow: confirm in a terminal when the router is unsure or disagrees
  if (!rg.ok) return finish(undefined, "needs-human", rg.reason);
  const gates = approvals(kind, kind === "new-project" ? "L" : rt.size);
  const maxUnits = kind === "new-project" ? 6 : 4;
  const isE2e = (name: string) => kind === "new-project" && name.startsWith(E2E_PREFIX);

  const c: BaseCtx = { work: resuming ? resolve(runDir, "work") : prepareWorkdir(src, runDir), runDir, models, task, usage: {}, practices: kind === "new-project" ? "" : loadPractices(src) + loadLessons(src) };
  if (rg.note) audit(c, { step: "router", note: rg.note });
  // Browser tests: the task says how to start the app; the config is written (and re-written before every orchestrator test run) from that alone.
  if (task.ui !== undefined && !validUi(task.ui)) return finish(c, "needs-human", 'task.json "ui" must be {"command": "<start the app>", "url": "http://localhost:<port>"}');
  if (task.checks !== undefined && !validChecks(task.checks)) return finish(c, "needs-human", 'task.json "checks" must look like {"install"?, "typecheck"?, "lint"?, "build"?: "<command>", "run"?: {"command", "url": "http://localhost:<port>"}}');
  const overBy = (): string | undefined => overBudget(c) ? `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})` : undefined;
  const revise = (what: string, fb: string) => `\n\nThe reviewer did not approve your previous ${what}. Revise it to address this feedback and write the file again:\n${fb}\n`;
  try {
    const { maxRetries } = models.limits;
    // --commit / --push: the run's repo (its .git is moved out of the agents' folder), the factory's own commits, and an approved push at the end.
    const gitOpts = opts.git; const commits: string[] = []; let repo: Repo | undefined;
    if (gitOpts?.commit || gitOpts?.push) {
      if (kind === "new-project" && gitOpts.push) return finish(c, "needs-human", "a new project has no remote to push to: use --commit, then push the project folder yourself");
      try { repo = prepareRepo(c.work, runDir, { resuming, branch: gitOpts.branch, allowInit: kind === "new-project" }); audit(c, { step: "git", branch: repo.branch }); }
      catch (e) { if (e instanceof GitError) return finish(c, "needs-human", e.message); throw e; }
    }
    const commit = (what: string, detail = ""): string | undefined => { // returns the reason to stop; nothing to commit is fine
      if (!repo) return undefined;
      try {
        const sha = commitAll(repo, `factory: ${what}\n\n${detail ? detail + "\n\n" : ""}Factory-Run: ${basename(runDir)}`);
        if (sha) { commits.push(sha); audit(c, { step: "commit", sha, message: what }); }
        return undefined;
      } catch (e) { if (e instanceof GitError) return `git commit failed: ${e.message}`; throw e; }
    };
    const afterDone = async (r: FeatureResult): Promise<FeatureResult> => {
      if (!repo || r.status !== "done") return r;
      const s = await shipRun(c, repo, gitOpts!, auto, `factory: final changes after review\n\nFactory-Run: ${basename(runDir)}`, commits);
      r.git = { commits: s.commits, pushed: s.pushed };
      if (s.stop) { r.status = "needs-human"; r.reason = s.stop; }
      writeFileSync(resolve(runDir, "result.json"), JSON.stringify(r, null, 2));
      return r;
    };
    writePrep(c.work); // .factory/prep.sh: env, database, shared-package builds (read by the test and check commands)
    const vars = { title: task.title, body: task.body ?? "", profile: knowledge(c.work), ...stackVars(c.work) };
    // The factory works out how to install and start the project itself (see appdetect.ts); explicit task.json / factory.json settings win.
    // Before the baseline: the project's own tests need its dependencies.
    if (kind !== "new-project") {
      const pa = prepareApp(task, c.work, { resuming, ops: realOps(c, vars.profile), log: (e) => audit(c, e) });
      if (pa.error) return finish(c, "needs-human", pa.error);
      const ui = uiPackage(c.work);
      if (ui && !resuming && /^[\w@./-]+$/.test(ui)) { // node_modules lives in a Docker volume now, so the docs are looked for in there
        const f = dockerRun({ dir: c.work, entrypoint: "sh", args: ["-c", `find /work -maxdepth 5 -path "*/node_modules/${ui}/agents" -print -quit`], label: "find the UI package docs" });
        audit(c, { step: "ui-package", name: ui, docs: f.stdout.trim().replace("/work/", "") || "not found in node_modules (the private package may not have installed)" });
      }
      if (!resuming) writeMeta(runDir, { kind, src: resolve(src), task, git: opts.git }); // the detected start command is part of the run's record
    }
    if (task.ui) { registerUi(c.work, task.ui); writeUiConfig(c.work, task.ui); audit(c, { step: "ui", command: task.ui.command, url: task.ui.url }); }
    // On resume the baseline comes from the file saved at the start of the run: the working copy has changed since.
    const baseFile = resolve(runDir, "baseline.json");
    const saved = resuming ? readJson<Snapshot>(baseFile) : undefined;
    if (resuming && !saved) throw new Error(`cannot resume: ${baseFile} is missing (the run stopped before its baseline was recorded; start a new run)`);
    const base = saved ?? baseline(c.work);
    if (!saved && base.failed.includes(TEST_ERROR)) { audit(c, { step: "tests-error", output: lastRaw.slice(-1500) }); return finish(c, "needs-human", `the project's tests could not run in the sandbox (the shared packages did not build, the test database did not start, or the test runner crashed): ${lastRaw.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-400)}`); }
    if (!resuming) audit(c, { step: "baseline", passed: base.passed.length, failed: base.failed, flaky: base.flaky });
    if (base.failed.length) return finish(c, "needs-human", `baseline is not green (${base.failed.length} failing); a feature needs a clean start`);
    const sonarKey = `${kind}-${runDir.split(/[\\/]/).pop()}`;
    const sonarCfg = resuming ? ((await sonarUp()) ? await sonarSetup().catch(() => undefined) : undefined) : await sonarStart(c, sonarKey, base);
    sonar = sonarCfg ? "checked" : "skipped";
    if (!resuming) writeFileSync(baseFile, JSON.stringify(base, null, 2));

    // Project checks (type check, lint, build, start) run after the changes. A check that fails is also run on the untouched original, so only what THIS run breaks is blamed on it.
    const pc = projectChecks(c.work, task);
    const strictChecks = kind === "new-project"; // a new project has no earlier state to excuse a failing check
    const checksFile = resolve(runDir, "checks-baseline.json");
    const baseChecks: CheckResult[] = resuming ? (readJson<CheckResult[]>(checksFile) ?? []) : [];
    if (!resuming) { writeFileSync(checksFile, "[]"); audit(c, { step: "checks-baseline", configured: Object.keys(pc).filter((k) => k !== "install"), when: "lazy: a failing check is compared with the original" }); }
    // Runs the given checks; returns what to tell the coder (or the human) when one that passed before now fails.
    const gateChecks = (names: CheckName[]): string | undefined => {
      const now = runChecks(c.work, pc, names);
      if (!strictChecks && src && fillBaseline(baseChecks, now, pc, () => originalCopy(src, runDir))) { writeFileSync(checksFile, JSON.stringify(baseChecks, null, 2)); audit(c, { step: "checks-baseline", compared: baseChecks.map((r) => ({ name: r.name, ok: r.ok })) }); }
      const g = checkGate(baseChecks, now, strictChecks);
      audit(c, { step: "checks", results: now.map((r) => ({ name: r.name, ok: r.ok, seconds: r.seconds })), failed: g.failed.map((r) => r.name), alreadyFailing: g.preexisting.map((r) => r.name) });
      return g.failed.length ? describeFailed(g.failed) : undefined;
    };
    if (resuming) {
      for (const s of prior) if (s.agent && s.usage) c.usage[s.agent] = addUsage(c.usage[s.agent] ?? emptyUsage(), s.usage); // earlier spend counts against the budget
      audit(c, { step: "resume", skipping: [...new Set(prior.map((s) => s.step))].filter((x) => ["spec", "approve-spec", "approve-architecture", "e2e-red", "plan", "approve-plan", "red", "green", "chore-green"].includes(x)) });
    }

    // 4. final gate: nothing that passed before may fail; no new Sonar issues. Rerun after every review rework.
    const gate = async (): Promise<string | undefined> => {
      const end = runTests(c.work);
      const broke = base.passed.filter((n) => !end.passed.includes(n) && !base.flaky.includes(n) && !obsolete.has(n));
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
      const ck = gateChecks(ALL); // type check, lint, build, and the project actually starting
      if (ck) return `final gate: project checks failed\n${ck}`;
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
      lastPre = undefined;
      const pre = resolve(runDir, `pre-review-fix-${round}`);
      saveCopy(c.work, pre); lastPre = pre;
      const s = step(c, kind, "review-fix", "coder", { ...vars, findings: formatFindings(must) });
      if (s.bad.length) { restore(pre, c.work, s.bad, []); return finish(c, "escalated", `review rework changed test files (${s.bad.join(", ")}); rolled back`); }
      const again = await gate();
      if (again) return finish(c, "escalated", `after review rework: ${again}`);
    }
    lastPre = undefined;
    return finish(c, "done");
    };

    // Change requests (`factory amend`) are looked at between units and before the final gate, never in the middle of an agent step.
    const decide = async (where: string, canDefer: boolean): Promise<{ stop?: string; apply: Change[] }> => {
      const apply: Change[] = [];
      for (const ch of pendingChanges(runDir)) {
        const r = await choose(auto, `Change request ${ch.id} is waiting (${where}):\n  "${ch.text}"`,
          [{ key: "a", label: "apply" }, ...(canDefer ? [{ key: "l", label: "later" }] : []), { key: "i", label: "ignore" }], "a");
        audit(c, { step: "change-decision", id: ch.id, key: r.key, mode: r.mode });
        if (r.key === undefined) return { stop: `change request ${ch.id} is waiting and no human is available to decide (use a terminal, or --auto to apply it)`, apply };
        if (r.key === "q") return { stop: `stopped by the operator at change request ${ch.id}; it stays queued (resume the run to decide)`, apply };
        if (r.key === "i") settle(runDir, ch, "ignored");
        else if (r.key === "a") apply.push(ch);
      }
      return { apply };
    };
    const checkpoint = async (where: string, canDefer: boolean, applyOne: (ch: Change) => Promise<string | undefined>): Promise<string | undefined> => {
      const d = await decide(where, canDefer);
      if (d.stop) return d.stop;
      for (const ch of d.apply) { const stop = await applyOne(ch); if (stop) return stop; }
      return undefined;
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
      const gatePlan = () => reviewGate({
        auto, name: "plan", read: () => plan,
        redo: (fb) => { const o = overBy(); if (o) return o; step(c, kind, "chore-plan", "planner", { ...vars, feedback: revise("chore plan", fb) }); plan = readPlan(); return plan.trim() ? notChore(plan) : "chore plan revision produced no .factory/chore-plan.md"; },
        record: (g, shown, revision) => { audit(c, { step: "approve-plan", ...g, revision }); recordReview(c, "chore-plan", shown, g); },
      });
      if (gates.includes("plan") && !planDone) {
        const stop = await gatePlan();
        if (stop) return finish(c, "needs-human", stop);
      }
      let fb = "";
      const lastIdx = (n: string) => prior.map((x) => x.step).lastIndexOf(n);
      let ok = resuming && lastIdx("chore-green") > lastIdx("change-applied"); // an applied change request means the edit must be redone
      // A change request on a chore re-plans it (same approval) and redoes the edit on top of the current code.
      const applyChoreChange = async (ch: Change): Promise<string | undefined> => {
        const o = overBy(); if (o) return o;
        step(c, kind, "chore-plan", "planner", { ...vars, body: `${task.body ?? ""}\n\nChange request ${ch.id}: ${ch.text}`, feedback: `\n\nA CHANGE REQUEST arrived after you made your plan. Rewrite the plan so it also covers it:\n${ch.text}\n` });
        plan = readPlan();
        if (!plan.trim()) return "chore plan produced no .factory/chore-plan.md after the change request";
        const n = notChore(plan); if (n) return n;
        if (gates.includes("plan")) { const stop = await gatePlan(); if (stop) return stop; }
        task.body = `${task.body ?? ""}\n\nChange request ${ch.id} (${ch.ts.slice(0, 10)}): ${ch.text}`; vars.body = task.body;
        writeMeta(runDir, { kind, src: resolve(src), task, git: opts.git });
        audit(c, { step: "change-applied", id: ch.id });
        settle(runDir, ch, "applied");
        ok = false; fb = "";
        return undefined;
      };
      for (;;) {
        const stop = await checkpoint(ok ? "before the final gate" : "before the edit", !ok, applyChoreChange);
        if (stop) return finish(c, "needs-human", stop);
        for (let attempt = 1; attempt <= maxRetries && !ok; attempt++) {
          if (overBudget(c)) return finish(c, "escalated", `token budget exceeded (${totalTokens(spent(c))} > ${models.limits.maxTokensPerRun})`);
          const pre = resolve(runDir, "pre-chore");
          saveCopy(c.work, pre); lastPre = pre;
          const s = step(c, kind, "chore", "coder", { ...vars, plan, feedback: fb && `\n${fb}\n` });
          if (s.bad.length) { restore(pre, c.work, s.bad, []); fb = `You changed test files (${s.bad.join(", ")}). Tests are locked.`; continue; }
          const t = runTests(c.work);
          const broke = base.passed.filter((n) => !t.passed.includes(n) && !base.flaky.includes(n));
          if (!t.failed.length && !broke.length) { ok = true; audit(c, { step: "chore-green", passed: t.passed.length }); }
          else fb = `Tests fail after your change: ${[...t.failed, ...broke].join(", ")}.\n${t.raw.slice(-1200)}`;
        }
        lastPre = undefined;
        if (!ok) return finish(c, "escalated", `chore: tests still failing after ${maxRetries} attempts`);
        if (!pendingChanges(runDir).length) break; // nothing arrived while editing
      }
      const gc = commit(`chore ${task.title.slice(0, 70)}`);
      if (gc) return finish(c, "escalated", gc);
      return afterDone(await finishUp());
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
        saveCopy(c.work, pre); lastPre = pre;
        const s = step(c, kind, "e2e-test", "tester", { ...vars, feedback: fb && `\n${fb}\n` }, (p, before) => p === "test/e2e.test.ts" && !before.has(p));
        if (s.bad.length) { restore(pre, c.work, s.bad, []); fb = `You changed files you may not touch: ${s.bad.join(", ")}. Only add test/e2e.test.ts.`; continue; }
        const t = runTests(c.work);
        const fresh = t.failed.filter((n) => !base.passed.includes(n));
        const broke = base.passed.filter((n) => !t.passed.includes(n));
        if (fresh.length && fresh.every(isE2e) && !broke.length) { fresh.forEach((n) => pending.add(n)); audit(c, { step: "e2e-red", failing: fresh }); }
        else fb = broke.length ? `Existing tests broke: ${broke.join(", ")}.` : !fresh.length ? "None of your acceptance tests failed. They must fail now because the app does not exist yet." : `Every test name must start with "${E2E_PREFIX}". Offending: ${fresh.filter((n) => !isE2e(n)).join(", ")}`;
      }
      lastPre = undefined;
      if (!pending.size) return finish(c, "escalated", "could not write failing acceptance tests");
      const ge = commit("acceptance tests (red)", [...pending].map((n) => `- ${n}`).join("\n"));
      if (ge) return finish(c, "escalated", ge);
    }

    // 2. plan into units
    let feedback = "";
    let via = "planner";
    if (resuming && did("plan")) { const p = readJson<Unit[]>(resolve(c.work, ".factory", "plan.json")); if (validPlan(p, maxUnits)) { units = p; via = "earlier attempt of this run"; } }
    // adaptive depth: a small feature whose spec already lists its criteria needs no planner call; one unit carries them all
    if (kind === "feature" && rt.size === "S" && !detectStack(c.work).vitest.length) { // a workspace needs the planner: only it picks the package the test belongs to
      const crit = criteriaFrom(specText);
      if (crit.length >= 1 && crit.length <= 8) { units = [{ id: "u1", title: task.title.slice(0, 80), acceptance: crit, testFile: "test/u1.test.ts" }]; via = "spec (small task: planner skipped)"; }
    }
    const planLoop = () => {
      for (let attempt = 1; attempt <= maxRetries && !units.length; attempt++) {
        step(c, kind, "plan", "planner", { ...vars, feedback });
        const p = readJson<Unit[]>(resolve(c.work, ".factory", "plan.json"));
        const ok = validPlan(p, maxUnits);
        if (ok) units = p!; else feedback = `Your last plan.json was missing or invalid. Write a JSON array of 1-${maxUnits} units with id, title, acceptance[] and testFile (${stackVars(c.work).testFileRule}).`;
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
    if (resuming) { // change requests applied before the stop: same unit list, same approved-obsolete tests
      const applied = readJson<AppliedChange[]>(changesFile) ?? [];
      if (applied.length) units = applied[applied.length - 1].unitsAfter.map((u) => ({ ...u, status: undefined }));
      for (const a of applied) for (const n of a.obsolete) { obsolete.add(n); known.delete(n); }
      for (const u of units) if (did("green", u.id)) u.status = "done";
    }

    // A change request: plan only the delta on top of what is built. Finished and in-flight units are fixed; units not started are
    // replaced by the delta plan. Existing tests that the change makes wrong need a human's explicit approval (never --auto).
    const applyChange = async (ch: Change): Promise<string | undefined> => {
      const redIds = new Set(readAuditLog().filter((x) => x.step === "red").map((x) => x.unit));
      const fixed = units.filter((u) => u.status === "done" || redIds.has(u.id));
      const open = units.filter((u) => !fixed.includes(u));
      const lines = (us: Unit[], tag: (u: Unit) => string) => us.map((u) => `- ${u.id}: ${u.title}${tag(u)}`).join("\n") || "(none)";
      const cv = {
        ...vars, change: ch.text, fixed: lines(fixed, (u) => (u.status === "done" ? " [done]" : " [in progress]")), open: lines(open, () => ""),
        known: [...known].slice(0, 300).map((n) => `- ${n}`).join("\n") || "(none)",
      };
      const planFile = resolve(c.work, ".factory", "change-plan.json");
      const cur: { plan?: ChangePlan } = {};
      const produce = (feedback: string): string | undefined => {
        cur.plan = undefined;
        let fbk = feedback;
        for (let attempt = 1; attempt <= maxRetries && !cur.plan; attempt++) {
          const o = overBy(); if (o) return o;
          rmSync(planFile, { force: true });
          step(c, kind, "change-plan", "planner", { ...cv, feedback: fbk });
          const p = readJson<ChangePlan>(planFile);
          const bad = validChangePlan(p, known, (f) => existsSync(resolve(c.work, f)), maxUnits);
          if (bad) fbk = `${feedback}\n\nYour last change-plan.json was invalid: ${bad}.\n`; else cur.plan = p;
        }
        return cur.plan ? undefined : "could not produce a valid change plan";
      };
      const restartMsg = () => `change request ${ch.id} contradicts the approved spec/architecture (${cur.plan!.reason}), so the finished work cannot be built on. It stays queued: change it with \`factory amend\` or start a new run`;
      let stop = produce("");
      if (stop) return stop;
      if (cur.plan!.restart) return restartMsg();
      if (auto && cur.plan!.obsoletes?.length) return `change request ${ch.id} makes existing tests obsolete (${cur.plan!.obsoletes.map((o) => o.test).join("; ")}); --auto never approves that, rerun in a terminal`;
      stop = await reviewGate({
        auto, name: "change", read: () => describeChange(ch.id, ch.text, fixed, deltaUnits(ch.id, cur.plan!), cur.plan!),
        redo: (fb) => produce(revise("change plan", fb)) ?? (cur.plan!.restart ? restartMsg() : undefined),
        record: (g, shown, revision) => { audit(c, { step: "approve-change", id: ch.id, ...g, revision }); recordReview(c, "change", shown, g); },
      });
      if (stop) return stop;
      const add = deltaUnits(ch.id, cur.plan!);
      units = [...fixed, ...add];
      for (const o of cur.plan!.obsoletes ?? []) { obsolete.add(o.test); known.delete(o.test); }
      task.body = `${task.body ?? ""}\n\nChange request ${ch.id} (${ch.ts.slice(0, 10)}): ${ch.text}`; vars.body = task.body;
      writeMeta(runDir, { kind, src: resolve(src), task, git: opts.git });
      const specFile = resolve(c.work, ".factory", "spec.md");
      if (existsSync(specFile)) appendFileSync(specFile, `\n\n## Change request ${ch.id}\n${ch.text}\n`);
      const applied = readJson<AppliedChange[]>(changesFile) ?? [];
      applied.push({ id: ch.id, text: ch.text, unitsAfter: units.map((u) => ({ ...u, status: undefined })), obsolete: [...obsolete] });
      writeFileSync(changesFile, JSON.stringify(applied, null, 2));
      audit(c, { step: "change-applied", id: ch.id, units: add.map((u) => u.id), obsoletes: (cur.plan!.obsoletes ?? []).map((o) => o.test) });
      settle(runDir, ch, "applied");
      return undefined;
    };

    // One unit: tests first (must fail), then code (must pass). Returns the reason to escalate, or undefined when the unit is done.
    const runUnit = (u: Unit): string | undefined => {
      if (u.ui && !task.ui) return `unit ${u.id} needs a browser test, but the factory could not find a way to start the app in the sandbox (see the app-detect step in the audit log; or set "ui" in task.json / factory.json)`;
      const uiHint = u.ui && task.ui ? `
This unit is behaviour a user sees in a browser. Prove it with a real-browser Playwright spec at \`${UI_SPECS}/${u.id}.spec.ts\` (import { test, expect } from "@playwright/test"). The app is started for you (\`${task.ui.command}\`) and the baseURL is ${task.ui.url}, so use relative URLs like page.goto("/"). Assert on what a user sees, with role and text locators, not CSS internals. Run it with \`playwright test --config ${UI_CONFIG}\` (headless Chromium, no network). Add a node test in \`${u.testFile}\` only for pure logic.
` : "";
      const uv = {
        ui: uiHint, ...stackVars(c.work),
        profile: vars.profile, unitId: u.id, unitTitle: u.title, acceptance: u.acceptance.map((a) => `- ${a}`).join("\n"), testFile: u.testFile,
        rewrites: u.rewrites?.length ? `\nYou may ALSO rewrite these existing test files, because an approved change request made some of their tests obsolete: ${u.rewrites.join(", ")}. Keep every test there that is still correct; change only what the change request invalidates.\n` : "",
      };
      // red: new test file only (plus files a human approved for rewriting); its tests must fail, and nothing that passed may break
      let red = resuming && did("red", u.id);
      let fbk = "";
      for (let attempt = 1; attempt <= maxRetries && !red; attempt++) {
        const o = overBy(); if (o) return o;
        const pre = resolve(runDir, `pre-${u.id}-test`);
        saveCopy(c.work, pre); lastPre = pre;
        const s = step(c, kind, "unit-test", "tester", { ...uv, feedback: fbk && `\n${fbk}\n` }, (p, before) => isTestPath(p) && (!before.has(p) || (u.rewrites ?? []).includes(p)));
        if (s.bad.length) { restore(pre, c.work, s.bad, []); fbk = `You changed files you may not touch: ${s.bad.join(", ")}. Only add ${u.ui ? `${UI_SPECS}/${u.id}.spec.ts and ` : ""}${u.testFile}${u.rewrites?.length ? ` (and rewrite ${u.rewrites.join(", ")})` : ""}.`; continue; }
        const t = runTests(c.work);
        if (t.failed.includes(TEST_ERROR)) { fbk = `The tests could not run (setup failed, or the test runner crashed). Fix that first:\n${t.raw.slice(-1500)}`; continue; }
        if (t.failed.includes(UI_ERROR)) { fbk = `The browser tests could not run (the app did not start, or the spec has an error). Fix that first:\n${t.raw.slice(-1500)}`; continue; }
        const fresh = t.failed.filter((n) => !known.has(n) && !isE2e(n)); // acceptance tests are expected to be failing: they prove nothing about this unit
        const broke = [...known].filter((n) => !t.passed.includes(n));
        if (fresh.length && !broke.length) { red = true; u.status = undefined; audit(c, { step: "red", unit: u.id, failing: fresh }); }
        else fbk = broke.length ? `Existing tests broke: ${broke.join(", ")}.` : "None of your new tests failed. They must fail now because the feature is missing.";
      }
      lastPre = undefined;
      if (!red) { u.status = "failed"; return `unit ${u.id}: could not write failing tests`; }

      // green: code only; all tests must pass, test files untouched (enforced by the phase guard)
      let green = false;
      fbk = "";
      for (let attempt = 1; attempt <= maxRetries && !green; attempt++) {
        const o = overBy(); if (o) return o;
        const pre = resolve(runDir, `pre-${u.id}-code`);
        saveCopy(c.work, pre); lastPre = pre;
        const s = step(c, kind, "unit-code", "coder", { ...uv, feedback: fbk && `\n${fbk}\n` });
        if (s.bad.length) { restore(pre, c.work, s.bad, []); fbk = `You changed test files (${s.bad.join(", ")}). Fix the code, never the tests.`; continue; }
        const t = runTests(c.work);
        if (!t.failed.filter((n) => !isE2e(n)).length) {
          const ck = gateChecks(FAST); // the unit is not done while it breaks the type check or lint
          if (ck) { fbk = `The tests pass, but the project checks fail. Fix the code:\n${ck}`; continue; }
          green = true; t.passed.forEach((n) => known.add(n)); audit(c, { step: "green", unit: u.id, passed: t.passed.length, files: s.changed });
        }
        else fbk = `These tests still fail: ${t.failed.filter((n) => !isE2e(n)).join(", ")}.\n${t.raw.slice(-1200)}`;
      }
      lastPre = undefined;
      if (!green) { u.status = "failed"; return `unit ${u.id}: tests still failing after ${maxRetries} attempts`; }
      u.status = "done";
      return undefined;
    };

    for (;;) {
      const stop = await checkpoint("before the next unit", units.some((u) => u.status !== "done"), applyChange);
      if (stop) return finish(c, "needs-human", stop);
      const next = units.find((u) => u.status !== "done");
      if (!next) break; // the checkpoint above was the last look before the final gate
      const why = runUnit(next);
      if (why) return finish(c, "escalated", why);
      const gu = commit(`${next.id} ${next.title.slice(0, 70)}`, next.acceptance.map((a) => `- ${a}`).join("\n")); // one commit per finished unit
      if (gu) return finish(c, "escalated", gu);
    }

    return afterDone(await finishUp());
  } catch (e) {
    if (e instanceof ProviderError) return finish(c, "escalated", e.message);
    if (e instanceof ChangeRequested) { // `factory amend --now`: undo the step in flight, then continue as a resume; the checkpoint picks the change up
      if (lastPre) rollbackTo(lastPre, c.work);
      clearUrgent(runDir);
      audit(c, { step: "interrupted", by: "change request (--now)", rolledBack: lastPre !== undefined });
      return runBuild(kind, { ...opts, task, resume: runDir });
    }
    throw e;
  }
}
