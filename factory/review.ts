import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { writePatch } from "./apply.ts";
import { readJson, step } from "./runtime.ts";
import { stackFindings } from "./stack.ts";
import type { BaseCtx } from "./runtime.ts";

export type Severity = "blocker" | "major" | "minor";
export interface Finding { severity: Severity; category: string; file?: string; message: string; fix?: string }

const SEVERITIES: Severity[] = ["blocker", "major", "minor"];

// A review is valid only if every finding has a known severity and a message. `findings: []` is a valid approval.
export function parseReview(raw: unknown): Finding[] | undefined {
  const list = (raw as { findings?: unknown } | undefined)?.findings;
  if (!Array.isArray(list)) return undefined;
  const out: Finding[] = [];
  for (const f of list as Record<string, unknown>[]) {
    if (!f || !SEVERITIES.includes(f.severity as Severity) || typeof f.message !== "string" || !f.message.trim()) return undefined;
    out.push({
      severity: f.severity as Severity, category: String(f.category ?? "quality"), message: f.message.trim(),
      file: typeof f.file === "string" ? f.file : undefined, fix: typeof f.fix === "string" ? f.fix : undefined,
    });
  }
  return out;
}

// The verdict comes from the findings, never from what the reviewer says about itself.
export const blocking = (fs: Finding[]): Finding[] => fs.filter((f) => f.severity !== "minor");

export const formatFindings = (fs: Finding[]): string =>
  fs.map((f, i) => `${i + 1}. [${f.severity}/${f.category}]${f.file ? ` ${f.file}` : ""}: ${f.message}${f.fix ? ` Suggested fix: ${f.fix}` : ""}`).join("\n");

// Runs the reviewer (read-only, diff plus spec plus standards) and returns its validated findings.
export function runReview(c: BaseCtx, workflow: string, o: { src: string; vars: Record<string, string>; maxAttempts: number }): { parsed: boolean; findings: Finding[] } {
  const patch = writePatch(c.runDir, o.src, c.work);
  const diff = patch.length > 14_000 ? patch.slice(0, 14_000) + "\n... (diff truncated)" : patch;
  let spec = "";
  try { spec = readFileSync(resolve(c.work, ".factory", "spec.md"), "utf8"); } catch { /* fix runs have no spec */ }
  const file = resolve(c.work, ".factory", "review.json");
  for (let attempt = 1; attempt <= o.maxAttempts; attempt++) {
    rmSync(file, { force: true }); // never accept a stale review
    step(c, workflow, "review", "reviewer", { ...o.vars, spec: spec || "(no written spec)", diff });
    const findings = parseReview(readJson(file));
    // the stack standards are checked by code, not left to the reviewer's attention
    if (findings) return { parsed: true, findings: [...stackFindings(o.src, c.work), ...findings] };
  }
  return { parsed: false, findings: [] };
}
