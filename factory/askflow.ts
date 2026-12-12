import { mkdirSync, writeFileSync } from "node:fs";
import { logsRoot } from "./logs.ts";
import { resolve } from "node:path";
import { loadModels } from "./models.ts";
import { emptyUsage } from "./agent.ts";
import type { Usage } from "./agent.ts";
import { audit, step, spent } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";
import { prepareWorkdir } from "./sandbox.ts";
import { loadPractices } from "./practices.ts";
import { knowledge } from "./codekb.ts";
import { writeMeta } from "./pr.ts";

export interface AskResult { status: "answered" | "escalated"; reason?: string; answer: string; runDir: string; usage: Usage; changed: string[] }

// Read-only Q&A on a throwaway copy of the repo. Same sandbox, guard, audit and token accounting as the other workflows; no patch is produced.
export async function runAsk(opts: { src: string; question: string; modelsPath?: string; runRoot?: string }): Promise<AskResult> {
  const models = loadModels(opts.modelsPath);
  const runDir = resolve(opts.runRoot ?? logsRoot(), `ask-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  const task = { title: opts.question.split("\n")[0].slice(0, 120), body: opts.question };
  writeMeta(runDir, { kind: "ask", src: resolve(opts.src), task });
  const c: BaseCtx = { work: prepareWorkdir(opts.src, runDir), runDir, models, task, usage: {}, practices: loadPractices(opts.src) };
  let res: AskResult;
  try {
    const { r, changed, bad } = step(c, "ask", "ask", "ask", { body: opts.question, title: task.title, profile: knowledge(c.work) });
    // A read-only step that touched files is a guard violation: do not trust the run.
    res = bad.length
      ? { status: "escalated", reason: `read-only step changed files: ${bad.join(", ")}`, answer: r.text, runDir, usage: spent(c), changed }
      : r.text ? { status: "answered", answer: r.text, runDir, usage: spent(c), changed }
        : { status: "escalated", reason: "agent returned no answer", answer: "", runDir, usage: spent(c), changed };
  } catch (e) {
    res = { status: "escalated", reason: (e as Error).message, answer: "", runDir, usage: spent(c) ?? emptyUsage(), changed: [] };
  }
  audit(c, { step: "result", status: res.status, reason: res.reason });
  writeFileSync(resolve(runDir, "result.json"), JSON.stringify(res, null, 2));
  writeFileSync(resolve(runDir, "answer.md"), res.answer + "\n");
  return res;
}
