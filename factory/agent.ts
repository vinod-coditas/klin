import { existsSync, readFileSync } from "node:fs";
import { dockerRun } from "./sandbox.ts";
import { activeTimeoutMs, opencodeConfig } from "./models.ts";
import type { RunResult } from "./sandbox.ts";

import { standardsFor } from "./standards.ts";

export function renderPrompt(workflow: string, step: string, vars: Record<string, string>, extra = ""): string {
  // fix, new-project and chore reuse the feature prompts for shared steps (unit-test, unit-code, review, review-fix) unless they have their own
  const own = `workflows/${workflow}/${step}.md`;
  const tpl = readFileSync(existsSync(own) ? own : `workflows/feature/${step}.md`, "utf8");
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "") + standardsFor(step) + extra;
}

export interface Usage { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number; steps: number }
export const emptyUsage = (): Usage => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, steps: 0 });
export const totalTokens = (u: Usage) => u.input + u.output + u.reasoning;

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input, output: a.output + b.output, reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, cost: a.cost + b.cost, steps: a.steps + b.steps,
  };
}

// `opencode run --format json` prints one JSON event per line; step_finish events carry tokens and cost.
export class ProviderError extends Error {}

export function parseRun(stdout: string): { usage: Usage; text: string; providerError?: string } {
  const usage = emptyUsage();
  const text: string[] = [];
  let providerError: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "step_finish" && e.part?.tokens) {
        const t = e.part.tokens;
        usage.input += t.input ?? 0;
        usage.output += t.output ?? 0;
        usage.reasoning += t.reasoning ?? 0;
        usage.cacheRead += t.cache?.read ?? 0;
        usage.cacheWrite += t.cache?.write ?? 0;
        usage.cost += e.part.cost ?? 0;
        usage.steps += 1;
      } else if (e.type === "text" && typeof e.part?.text === "string") text.push(e.part.text);
      else if (e.type === "error") providerError = `${e.error?.type ?? "error"}: ${String(e.error?.message ?? "").slice(0, 200)}`;
    } catch { /* not an event line */ }
  }
  return { usage, text: text.join("\n").trim(), providerError };
}

// One OpenCode run inside the sandbox. `phase` selects the guard's edit rules.
export type AgentCall = { dir: string; phase: string; model: string; prompt: string; timeoutMs?: number };
export type AgentOut = RunResult & { usage: Usage; text: string; providerError?: string };
// Test seam: orchestrator tests swap in a scripted agent so workflow checks run without a model.
let override: ((o: AgentCall) => AgentOut) | undefined;
export const setAgentRunner = (f: typeof override): void => { override = f; };

// A busy or restarting GPU (502/503/429, dropped connection) is worth a short wait; a wrong key or URL (401/403/404) is not.
export const isTransient = (text: string): boolean => !/\b(401|403|404)\b/.test(text) && /\b(429|50[0-4])\b|overload|unavailable|temporar|rate.?limit|ECONN|socket|timed? ?out|fetch failed/i.test(text);
const sleep = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function runAgent(o: AgentCall): AgentOut {
  if (override) return override(o);
  const cfg = opencodeConfig();
  const wait = Number(process.env.FACTORY_LLM_RETRY_WAIT_MS ?? 15_000);
  for (let attempt = 1; ; attempt++) {
    const r = dockerRun({
      dir: o.dir, label: `agent ${o.phase}`,
      env: { FACTORY_PHASE: o.phase, ...(cfg ? { OPENCODE_CONFIG_CONTENT: cfg, OPENCODE_DISABLE_MODELS_FETCH: "true" } : {}) }, // custom provider; the key itself goes in by name (see sandbox.ts)
      network: "proxy", // the model API is the only thing an agent may reach, via the allowlist proxy
      timeoutMs: o.timeoutMs ?? activeTimeoutMs(),
      args: ["run", "--standalone", "--auto", "--format", "json", "--model", o.model, o.prompt],
    });
    const out = { ...r, ...parseRun(r.stdout) };
    const err = out.providerError ?? (r.code ? r.stderr : "");
    if (attempt >= 3 || !err || !isTransient(err)) return out;
    sleep(wait); // the other GPU picks the retry up
  }
}
