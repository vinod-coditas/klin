import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { snapshotFiles } from "./files.ts";
import { writePatch } from "./apply.ts";

// PR description built from the run's own records (no model): what was asked, what changed, what proved it, what it cost.
export interface Meta { kind: string; src: string; task: { title: string; body?: string }; git?: { commit?: boolean; push?: boolean; branch?: string } }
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

// the body of a markdown section (heading or bold label), up to the next heading
export function section(md: string, name: string): string {
  const m = new RegExp(`^(?:#{1,4}\\s*|[-*]\\s*)?\\**${name}\\**:?[ \\t]*$([\\s\\S]*?)(?=^#{1,4}\\s|(?![\\s\\S]))`, "im").exec(md);
  return (m?.[1] ?? "").trim();
}

export interface TraceRow { requirement: string; unit: string; tests: string[]; files: string[] }

// requirement -> unit -> tests that failed first -> files the code step changed. Built only from what the run recorded.
export function traceability(res: Record<string, any>, audit: Record<string, any>[]): TraceRow[] {
  const rows: TraceRow[] = [];
  for (const u of (res.units ?? []) as { id: string; acceptance?: string[]; status?: string }[]) {
    const tests: string[] = audit.filter((s) => s.step === "red" && s.unit === u.id).flatMap((s) => s.failing ?? []);
    const files: string[] = [...new Set(audit.filter((s) => s.step === "green" && s.unit === u.id).flatMap((s) => s.files ?? []) as string[])].sort();
    for (const a of u.acceptance ?? []) rows.push({ requirement: a, unit: u.id, tests, files });
  }
  if (!rows.length) {
    const repro = audit.find((s) => s.failingTest);
    const patch = audit.filter((s) => s.step === "patch" && s.agent).flatMap((s) => s.changed ?? []);
    if (repro) rows.push({ requirement: "reported bug", unit: "fix", tests: [repro.failingTest], files: [...new Set(patch as string[])].sort() });
  }
  return rows;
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
  const ck = [...audit].reverse().find((s) => s.step === "checks") as { results?: { name: string; ok: boolean }[]; alreadyFailing?: string[] } | undefined;
  if (ck?.results?.length) out.push(`- Project checks: ${ck.results.map((r) => `${r.name} ${r.ok ? "ok" : ck.alreadyFailing?.includes(r.name) ? "failing before this change (not blamed on it)" : "FAILED"}`).join(", ")}`);
  out.push(`- SonarQube: ${res.sonar ?? "n/a"}`, "");

  const readWork = (f: string) => { try { return readFileSync(resolve(res.workDir, ".factory", f), "utf8"); } catch { return ""; } };
  const assumptions = section(readWork("spec.md"), "Assumptions"), decisions = section(readWork("architecture.md"), "Decisions");
  if (assumptions) out.push("## Assumptions the agents made", assumptions, "");
  if (decisions) out.push("## Design decisions", decisions, "");
  const reviewsDir = resolve(runDir, "reviews");
  if (existsSync(reviewsDir)) out.push("## Human review points", ...readdirSync(reviewsDir).sort().map((f) => { const t = readFileSync(resolve(reviewsDir, f), "utf8"); return `- ${f.replace(/\.md$/, "")}: ${/^Decision: (.*)$/m.exec(t)?.[1] ?? "?"}`; }), "");
  const trace = traceability(res, audit);
  if (trace.length) {
    out.push("## Traceability", "Each requirement, the tests that failed before the code existed, and the files the code step changed (mapped per unit; tests are not tagged per criterion).", "", "| Requirement | Unit | Tests (failed first) | Code files |", "|---|---|---|---|");
    for (const r of trace) out.push(`| ${r.requirement.replace(/\|/g, "/")} | ${r.unit} | ${r.tests.map((t) => "`" + t.replace(/\|/g, "/") + "`").join("<br>") || "-"} | ${r.files.map((x) => "`" + x + "`").join(", ") || "-"} |`);
    out.push("");
    writeFileSync(resolve(runDir, "traceability.json"), JSON.stringify(trace, null, 2));
  }

  out.push("## Cost", `- ${((u.input ?? 0) + (u.output ?? 0) + (u.reasoning ?? 0)).toLocaleString()} tokens (${(u.input ?? 0).toLocaleString()} in, ${(u.output ?? 0).toLocaleString()} out, ${(u.reasoning ?? 0).toLocaleString()} reasoning, ${(u.cacheRead ?? 0).toLocaleString()} cached), $${(u.cost ?? 0).toFixed(4)}, ${Math.round(res.seconds ?? 0)}s`);
  for (const [a, v] of Object.entries<any>(res.usageByAgent ?? {})) out.push(`  - ${a}: ${((v.input ?? 0) + (v.output ?? 0) + (v.reasoning ?? 0)).toLocaleString()} tokens`);
  out.push("", `<sub>Run: \`${basename(runDir)}\` · full audit in \`audit.jsonl\`</sub>`, "");
  if (res.workDir && existsSync(res.workDir)) writePatch(runDir, meta.src, res.workDir);
  const md = out.join("\n");
  writeFileSync(resolve(runDir, "pr.md"), md);
  return md;
}
