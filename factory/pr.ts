import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { snapshotFiles } from "./files.ts";
import { writePatch } from "./apply.ts";

// PR description built from the run's own records (no model): what was asked, what changed, what proved it, what it cost.
export interface Meta { kind: string; src: string; task: { title: string; body?: string } }
export const writeMeta = (runDir: string, m: Meta): void => writeFileSync(resolve(runDir, "run.json"), JSON.stringify(m, null, 2));

const readJson = <T>(p: string): T | undefined => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")) as T; } catch { return undefined; } };
const id = (p: string) => "n" + p.replace(/[^A-Za-z0-9]/g, "_");

export function changeSet(src: string, work: string): { added: string[]; modified: string[]; deleted: string[] } {
  const a = snapshotFiles(src), b = snapshotFiles(work);
  return {
    added: [...b.keys()].filter((p) => !a.has(p)).sort(),
    modified: [...b.keys()].filter((p) => a.has(p) && a.get(p) !== b.get(p)).sort(),
    deleted: [...a.keys()].filter((p) => !b.has(p)).sort(),
  };
}

export function mermaid(title: string, cs: ReturnType<typeof changeSet>): string {
  const t = title.replace(/["\n]/g, " ").slice(0, 70);
  const lines = ["```mermaid", "flowchart LR", `  task["${t}"]`];
  const all: [string, string][] = [...cs.added.map((p): [string, string] => [p, "added"]), ...cs.modified.map((p): [string, string] => [p, "modified"]), ...cs.deleted.map((p): [string, string] => [p, "deleted"])];
  const dirs = new Map<string, [string, string][]>();
  for (const f of all) { const d = dirname(f[0]); dirs.set(d, [...(dirs.get(d) ?? []), f]); }
  for (const [d, fs] of dirs) {
    lines.push(`  subgraph ${id("d" + d)}["${d === "." ? "(root)" : d}/"]`);
    for (const [p, st] of fs) lines.push(`    ${id(p)}["${basename(p)}"]:::${st}`);
    lines.push("  end");
    for (const [p] of fs) lines.push(`  task --> ${id(p)}`);
  }
  lines.push("  classDef added fill:#d4f5dc,stroke:#1b7f3b", "  classDef modified fill:#fff3c4,stroke:#b58900", "  classDef deleted fill:#f8d7da,stroke:#b3261e", "```");
  return lines.join("\n");
}

export function buildPr(runDir: string): string {
  const meta = readJson<Meta>(resolve(runDir, "run.json"));
  const res = readJson<Record<string, any>>(resolve(runDir, "result.json"));
  if (!meta || !res) throw new Error(`${runDir} has no run.json/result.json (run did not finish?)`);
  const audit = existsSync(resolve(runDir, "audit.jsonl"))
    ? readFileSync(resolve(runDir, "audit.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
    : [];
  const cs = res.workDir && existsSync(res.workDir) ? changeSet(meta.src, res.workDir) : { added: [], modified: [], deleted: [] };
  const list = (h: string, xs: string[]) => (xs.length ? `- ${h}: ${xs.map((x) => `\`${x}\``).join(", ")}\n` : "");
  const u = res.usage ?? {};
  const out: string[] = [`# ${meta.kind === "fix" ? "Fix" : meta.kind === "new-project" ? "New project" : meta.kind === "chore" ? "Chore" : "Feature"}: ${meta.task.title}`, ""];
  out.push(`**Result:** ${res.status}${res.reason ? ` — ${res.reason}` : ""}`, "");
  if (meta.task.body) out.push("## Task", meta.task.body, "");
  out.push("## What changed", list("Added", cs.added) + list("Modified", cs.modified) + list("Deleted", cs.deleted) || "- no file changes", "", mermaid(meta.task.title, cs), "");

  out.push("## Evidence");
  const base = audit.find((s) => s.step === "baseline");
  if (base) out.push(`- Baseline before the change: ${base.passed} passing, ${base.failed?.length ?? 0} failing, ${base.flaky?.length ?? 0} flaky`);
  const repro = audit.find((s) => s.failingTest);
  if (repro) out.push(`- Failing test written first: \`${repro.failingTest}\``);
  const hyp = audit.find((s) => s.step === "test-hypotheses" && s.confirmed);
  if (hyp) out.push(`- Root cause confirmed by experiment: hypothesis ${hyp.confirmed.join(", ")}`);
  for (const s of audit.filter((x) => x.step === "red")) out.push(`- Unit ${s.unit}: tests failed before coding (${s.failing.length}) as required`);
  for (const s of audit.filter((x) => x.step === "green")) out.push(`- Unit ${s.unit}: ${s.passed} tests pass after coding`);
  const gate = [...audit].reverse().find((s) => s.step === "regression-diff" || s.step === "final-gate");
  if (gate) {
    const blocked = gate.ok === false || gate.failed?.length || gate.broke?.length || gate.newSonarIssues?.length;
    out.push(`- Regression gate: ${blocked ? "BLOCKED" : "clean"}; no previously passing test broke: ${!(gate.newlyFailing?.length || gate.broke?.length)}; new Sonar issues: ${gate.newSonarIssues?.length ?? 0}`);
  }
  out.push(`- SonarQube: ${res.sonar ?? "n/a"}`, "");

  out.push("## Cost", `- ${((u.input ?? 0) + (u.output ?? 0) + (u.reasoning ?? 0)).toLocaleString()} tokens (${(u.input ?? 0).toLocaleString()} in, ${(u.output ?? 0).toLocaleString()} out, ${(u.reasoning ?? 0).toLocaleString()} reasoning, ${(u.cacheRead ?? 0).toLocaleString()} cached), $${(u.cost ?? 0).toFixed(4)}, ${Math.round(res.seconds ?? 0)}s`);
  for (const [a, v] of Object.entries<any>(res.usageByAgent ?? {})) out.push(`  - ${a}: ${((v.input ?? 0) + (v.output ?? 0) + (v.reasoning ?? 0)).toLocaleString()} tokens`);
  out.push("", `<sub>Run: \`${basename(runDir)}\` · full audit in \`audit.jsonl\`</sub>`, "");
  if (res.workDir && existsSync(res.workDir)) writePatch(runDir, meta.src, res.workDir);
  const md = out.join("\n");
  writeFileSync(resolve(runDir, "pr.md"), md);
  return md;
}
