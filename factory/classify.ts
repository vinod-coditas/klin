import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { route, approvals } from "./router.ts";
import type { Route, Task, TaskType } from "./router.ts";
import { runAgent } from "./agent.ts";
import type { Usage } from "./agent.ts";
import type { Models } from "./models.ts";

const TYPES = ["fix", "feature", "new-project", "chore"] as const;

const PROMPT = (t: Task) => `Classify this software task. Reply with ONLY one JSON object, no other text:
{"type":"fix|feature|new-project|chore|unknown","reason":"<one short sentence>"}

- fix: something that exists behaves wrongly (bug, crash, wrong output, regression)
- feature: a new capability added to an existing codebase
- new-project: starting a new app, service or repository from nothing
- chore: refactor, upgrade, migration, docs, lint or tooling with no intended behaviour change
- unknown: too vague to act on without asking the human

Title: ${t.title}
Details: ${t.body ?? "(none)"}`;

export function parseClassification(text: string): { type: TaskType | "unknown"; reason: string } {
  const m = /\{[\s\S]*?\}/.exec(text);
  if (!m) return { type: "unknown", reason: "model reply had no JSON" };
  try {
    const o = JSON.parse(m[0]);
    if ((TYPES as readonly string[]).includes(o.type)) return { type: o.type, reason: String(o.reason ?? "").slice(0, 160) };
  } catch { /* fall through */ }
  return { type: "unknown", reason: "model reply was not a valid classification" };
}

// Layered router: rules first (free, deterministic); a cheap model only when the rules are unsure; otherwise a human.
// The model never overrides a confident rule result, and an invalid or hedged answer goes to a human, never a guess.
export function routeTask(task: Task, models: Models, scratchDir = ".factory/classify"): Route & { usage?: Usage; by: "rules" | "model" } {
  const r = route(task);
  if (!r.needsHuman) return { ...r, by: "rules" };
  mkdirSync(scratchDir, { recursive: true });
  const out = runAgent({ dir: resolve(scratchDir), phase: "classify", model: models.tiers.cheap, prompt: PROMPT(task), timeoutMs: 120_000 });
  if (out.providerError) return { ...r, reasons: [...r.reasons, `model unavailable: ${out.providerError}`], by: "rules", usage: out.usage };
  const c = parseClassification(out.text);
  if (c.type === "unknown") return { ...r, reasons: [...r.reasons, `model: ${c.reason}`], by: "model", usage: out.usage };
  const type = c.type as TaskType;
  return { ...r, type, needsHuman: false, confidence: 0.6, approvals: approvals(type, r.size), reasons: [...r.reasons, `model: ${c.reason}`], by: "model", usage: out.usage };
}
