import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { route } from "./router.ts";
import type { Task } from "./router.ts";
import { loadModels, modelFor } from "./models.ts";
import type { Models } from "./models.ts";
import { newFixState, canPatch, recordPatch, onVerifyFailed, regressionDiff } from "./fix.ts";
import type { FixState, Hypothesis, Diff } from "./fix.ts";
import { prepareWorkdir } from "./sandbox.ts";
import { baseline, runTests } from "./tests.ts";
import { renderPrompt, runAgent, addUsage, emptyUsage, totalTokens, ProviderError } from "./agent.ts";
import type { Usage } from "./agent.ts";
import { snapshotFiles, changedPaths, violations, restore } from "./files.ts";
import { phaseAllows } from "./guard.ts";
import { analyze, setup, sonarUp } from "./sonar.ts";

export interface FixResult {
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

interface Ctx { work: string; runDir: string; models: Models; state: FixState; task: Task; usage: Record<string, Usage> }

const spent = (c: Ctx): Usage => Object.values(c.usage).reduce(addUsage, emptyUsage());
const overBudget = (c: Ctx): boolean => totalTokens(spent(c)) > c.models.limits.maxTokensPerRun;

function audit(c: Ctx, e: Record<string, unknown>): void {
  appendFileSync(resolve(c.runDir, "audit.jsonl"), JSON.stringify({ ts: new Date().toISOString(), actor: "orchestrator", ...e }) + "\n");
}

// Runs one agent step and enforces, after the fact, that it only touched what the phase allows.
function step(c: Ctx, phase: string, agent: string, vars: Record<string, string>, extraAllowed?: (p: string, before: Map<string, string>) => boolean) {
  const before = snapshotFiles(c.work);
  const t0 = Date.now();
  const r = runAgent({ dir: c.work, phase, model: modelFor(c.models, agent), prompt: renderPrompt("fix", phase, vars) });
  const changed = changedPaths(before, snapshotFiles(c.work));
  const bad = violations(changed, (p) => (extraAllowed ? extraAllowed(p, before) : phaseAllows(phase, p)));
  c.usage[agent] = addUsage(c.usage[agent] ?? emptyUsage(), r.usage);
  audit(c, { step: phase, agent, model: modelFor(c.models, agent), code: r.code, seconds: (Date.now() - t0) / 1000, usage: r.usage, changed, violations: bad, reply: r.text.slice(-300), providerError: r.providerError, stderr: r.code ? r.stderr.slice(-300) : undefined });
  // A provider failure (quota, auth, outage) is not a bad hypothesis: stop and tell the human, do not burn retries.
  if (r.providerError) throw new ProviderError(`model provider error in step ${phase}: ${r.providerError}`);
  return { r, changed, bad, before };
}

// Copy of the workdir (without harness/scratch dirs) to roll a bad step back to.
function saveCopy(work: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  cpSync(work, dest, { recursive: true, filter: (p) => !/[\\/](\.factory|\.opencode|node_modules)([\\/]|$)/.test(p) });
}

const readJson = <T>(path: string): T | undefined => {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
};

export async function runFix(opts: { src: string; task: Task; modelsPath?: string; runRoot?: string }): Promise<FixResult> {
  const t0 = Date.now();
  const models = loadModels(opts.modelsPath);
  const runDir = resolve(opts.runRoot ?? ".factory/runs", `fix-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  let sonarStatus: FixResult["sonar"] = "skipped"; // declared before finish(): the router path calls finish() early
  const finish = (c: Ctx | undefined, status: FixResult["status"], reason: string | undefined, extra: Partial<FixResult> = {}): FixResult => {
    const res: FixResult = {
      status, reason, runDir, workDir: c?.work, sonar: sonarStatus, cycles: c?.state.cycles ?? 0, hypotheses: c?.state.hypotheses ?? [], changed: [],
      seconds: (Date.now() - t0) / 1000, usage: c ? spent(c) : emptyUsage(), usageByAgent: c?.usage ?? {}, ...extra,
    };
    writeFileSync(resolve(runDir, "result.json"), JSON.stringify(res, null, 2));
    if (c) writeFileSync(resolve(runDir, "state.json"), JSON.stringify(c.state, null, 2));
    return res;
  };

  const rt = route(opts.task);
  if (rt.type !== "fix") return finish(undefined, "needs-human", `router: type=${rt.type} (${rt.reasons.join(", ")})`);

  const c: Ctx = { work: prepareWorkdir(opts.src, runDir), runDir, models, state: newFixState(models.limits.maxCycles), task: opts.task, usage: {} };
  try {
  const { maxRetries } = models.limits;
  const vars = { title: opts.task.title, body: opts.task.body ?? "" };

  // 1. baseline
  c.state.baseline = baseline(c.work);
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
    const s = step(c, "reproduce", "tester", { ...vars, feedback }, (p, before) => p.startsWith("test/") && !before.has(p));
    if (s.bad.length) {
      restore(preRepro, c.work, s.bad, []);
      feedback = `Your last attempt changed files you may not touch: ${s.bad.join(", ")}. Only add test/repro.test.ts.`;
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

    const after = runTests(c.work);
    let afterSonar: { key: string; rule: string; where: string; message: string }[] = [];
    if (sonarCfg) {
      try {
        afterSonar = await analyze(c.work, sonarKey, sonarCfg);
      } catch (e) {
        // fail closed: an unverifiable fix is escalated to a human, not passed
        audit(c, { step: "sonar-verify", error: String((e as Error).message).slice(0, 300) });
        return finish(c, "escalated", `Sonar gate could not run after the patch: ${String((e as Error).message).slice(0, 200)}`, { changed: p.changed });
      }
    }
    const afterSnap = { passed: after.passed, failed: after.failed, flaky: c.state.baseline!.flaky, sonarIssues: afterSonar.map((i) => i.key) };
    const diff = regressionDiff(c.state.baseline!, afterSnap, failingTest);
    const newSonar = afterSonar.filter((i) => diff.newSonarIssues.includes(i.key)).map((i) => `${i.rule} ${i.where} ${i.message}`);
    audit(c, { step: "regression-diff", ...diff, newSonar, patchViolations: p.bad });
    if (diff.ok && !p.bad.length) {
      return finish(c, "fixed", undefined, { diff, changed: p.changed });
    }
    if (newSonar.length) c.state.hypotheses.find((x) => x.id === h.id)!.evidence += `\nsonar: ${newSonar.join("; ")}`;
    onVerifyFailed(c.state, p.bad.length ? `patch touched forbidden files: ${p.bad.join(", ")}` : `newly failing: ${diff.newlyFailing.join(", ") || "none"}; repro passes: ${diff.reproPasses}`);
    restore(preDir, c.work, p.changed, ["test/"]);
  }
  return finish(c, "escalated", `no verified fix after ${c.state.cycles} cycles; rejected: ${c.state.hypotheses.map((h) => h.cause).join(" | ")}`);
  } catch (e) {
    if (e instanceof ProviderError) return finish(c, "escalated", e.message);
    throw e;
  }
}
