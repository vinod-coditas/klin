import { readFileSync } from "node:fs";
import { dockerRun } from "./sandbox.ts";
import type { RunResult } from "./sandbox.ts";

export function renderPrompt(workflow: string, step: string, vars: Record<string, string>): string {
  const tpl = readFileSync(`workflows/${workflow}/${step}.md`, "utf8");
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
}

// One OpenCode run inside the sandbox. `phase` selects the guard's edit rules.
export function runAgent(o: { dir: string; phase: string; model: string; prompt: string; timeoutMs?: number }): RunResult {
  return dockerRun({
    dir: o.dir,
    env: { FACTORY_PHASE: o.phase },
    timeoutMs: o.timeoutMs ?? 600_000,
    args: ["run", "--standalone", "--auto", "--model", o.model, o.prompt],
  });
}
