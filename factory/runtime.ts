import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { closeAgentLog, nextSeq, openAgentLog } from "./logs.ts";
import type { AgentMeta } from "./logs.ts";
import { relative, resolve } from "node:path";
import { modelFor } from "./models.ts";
import type { Models } from "./models.ts";
import { addUsage, emptyUsage, totalTokens, renderPrompt, runAgent, ProviderError } from "./agent.ts";
import type { Usage } from "./agent.ts";
import type { Task } from "./router.ts";
import { snapshotFiles, changedPaths, violations } from "./files.ts";
import { phaseAllows } from "./guard.ts";
import { analyze, setup as sonarSetup, sonarUp } from "./sonar.ts";
import type { Cfg as SonarCfg } from "./sonar.ts";
import type { Snapshot } from "./fix.ts";

// Pieces shared by every workflow (fix, feature, ...): audit log, one guarded agent step, budget, rollback copy.
export interface BaseCtx { work: string; runDir: string; models: Models; task: Task; usage: Record<string, Usage>; practices?: string }

export const spent = (c: BaseCtx): Usage => Object.values(c.usage).reduce(addUsage, emptyUsage());
export const overBudget = (c: BaseCtx): boolean => totalTokens(spent(c)) > c.models.limits.maxTokensPerRun;

export function audit(c: BaseCtx, e: Record<string, unknown>): void {
  appendFileSync(resolve(c.runDir, "audit.jsonl"), JSON.stringify({ ts: new Date().toISOString(), actor: "orchestrator", ...e }) + "\n");
}

// Runs one agent step and enforces, after the fact, that it only touched what the phase allows.
export function step(
  c: BaseCtx, workflow: string, phase: string, agent: string, vars: Record<string, string>,
  extraAllowed?: (p: string, before: Map<string, string>) => boolean,
) {
  const before = snapshotFiles(c.work);
  const t0 = Date.now();
  const model = modelFor(c.models, agent);
  const prompt = renderPrompt(workflow, phase, vars, c.practices);
  const meta: AgentMeta = { seq: nextSeq(c.runDir), phase, agent, model, startedAt: new Date(t0).toISOString(), status: "running" };
  const logDir = openAgentLog(c.runDir, meta, prompt); // written before the agent starts: a crash mid-step still leaves a trace
  audit(c, { step: "agent-start", phase, agent, model, seq: meta.seq });
  const r = runAgent({ dir: c.work, phase, model, prompt });
  const changed = changedPaths(before, snapshotFiles(c.work));
  const bad = violations(changed, (p) => (extraAllowed ? extraAllowed(p, before) : phaseAllows(phase, p)));
  c.usage[agent] = addUsage(c.usage[agent] ?? emptyUsage(), r.usage);
  const seconds = (Date.now() - t0) / 1000;
  const done: AgentMeta = { ...meta, seconds, code: r.code, changed, violations: bad, usage: r.usage, providerError: r.providerError,
    status: r.providerError ? "provider-error" : bad.length ? "violation" : r.code ? "failed" : "ok" };
  closeAgentLog(logDir, done, { stdout: r.stdout, stderr: r.stderr, reply: r.text });
  audit(c, { step: phase, agent, model, seq: meta.seq, log: relative(c.runDir, logDir).replace(/\\/g, "/"), status: done.status, code: r.code, seconds, usage: r.usage, changed, violations: bad, reply: r.text.slice(-300), providerError: r.providerError, stderr: r.code ? r.stderr.slice(-300) : undefined });
  // A provider failure (quota, auth, outage) is not a bad hypothesis: stop and tell the human, do not burn retries.
  if (r.providerError) throw new ProviderError(`model provider error in step ${phase}: ${r.providerError}`);
  return { r, changed, bad, before };
}

// Copy of the workdir (without harness/scratch dirs) to roll a bad step back to.
export function saveCopy(work: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  // Match against the path relative to the root: run folders live under .factory/, so testing the absolute path filtered out everything.
  cpSync(work, dest, { recursive: true, filter: (p) => !/(^|[\\/])(\.factory|\.opencode|\.git|node_modules)([\\/]|$)/.test(relative(work, p)) });
}

// Sonar baseline for a run. Optional: if SonarQube is down or fails, the gate is skipped and the result says so.
export async function sonarStart(c: BaseCtx, key: string, base: Snapshot): Promise<SonarCfg | undefined> {
  if (!(await sonarUp())) {
    audit(c, { step: "sonar-baseline", skipped: "SonarQube not UP" });
    return undefined;
  }
  try {
    const cfg = await sonarSetup();
    base.sonarIssues = (await analyze(c.work, key, cfg)).map((i) => i.key);
    audit(c, { step: "sonar-baseline", issues: base.sonarIssues.length });
    return cfg;
  } catch (e) {
    audit(c, { step: "sonar-baseline", skipped: String((e as Error).message).slice(0, 300) });
    return undefined;
  }
}

export const readJson =<T>(path: string): T | undefined => {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
};

// Every artifact a human saw at an approval gate, with the decision, kept in the run folder (reviews/<gate>-NN.md).
export function recordReview(c: BaseCtx, gate: string, shown: string, decision: { approved: boolean; mode: string; feedback?: string }): void {
  const dir = resolve(c.runDir, "reviews");
  mkdirSync(dir, { recursive: true });
  const n = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(gate + "-")).length + 1 : 1;
  writeFileSync(resolve(dir, `${gate}-${String(n).padStart(2, "0")}.md`), `# ${gate} review ${n}\n\nDecision: ${decision.approved ? "approved" : "not approved"} (${decision.mode})${decision.feedback ? `\nFeedback: ${decision.feedback}` : ""}\n\n---\n\n${shown}\n`);
}
