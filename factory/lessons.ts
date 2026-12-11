import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Lessons loop without a model: what went wrong or was flagged in earlier runs on this repo, taken from the run's own records
// (escalations, forbidden-file attempts, review findings, rejected hypotheses) and fed to the next run's prompts.
const MAX_KEPT = 30, MAX_SHOWN = 10;
const store = (src: string, base: string) => resolve(base, `${createHash("sha1").update(resolve(src)).digest("hex").slice(0, 10)}.md`);
const readJson = (p: string): any => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return undefined; } };

export function lessonsFrom(runDir: string): string[] {
  const out: string[] = [];
  const res = readJson(resolve(runDir, "result.json"));
  if (res && res.status !== "done" && res.status !== "fixed" && res.reason) out.push(`A run ended ${res.status}: ${String(res.reason).slice(0, 200)}`);
  const audit = existsSync(resolve(runDir, "audit.jsonl")) ? readFileSync(resolve(runDir, "audit.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
  for (const s of audit) {
    if (s.agent && s.violations?.length) out.push(`In step ${s.step} an agent tried to change files it may not touch: ${s.violations.slice(0, 3).join(", ")}`);
    if (s.step === "review" && s.round && s.items?.length) for (const i of s.items.filter((x: string) => !x.startsWith("minor")).slice(0, 3)) out.push(`The reviewer flagged: ${i}`);
  }
  const state = readJson(resolve(runDir, "state.json"));
  for (const h of (state?.hypotheses ?? []).filter((x: any) => x.status === "rejected").slice(0, 3)) out.push(`A bug hypothesis was rejected: ${String(h.cause).slice(0, 120)}${h.evidence ? ` (${String(h.evidence).slice(0, 100)})` : ""}`);
  return [...new Set(out)];
}

export function recordLessons(src: string, runDir: string, base = ".factory/lessons"): number {
  const fresh = lessonsFrom(runDir);
  if (!fresh.length) return 0;
  mkdirSync(base, { recursive: true });
  const f = store(src, base);
  const old = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l.startsWith("- ")) : [];
  const keep = [...old, ...fresh.map((l) => `- ${l}`)].filter((l, i, a) => a.indexOf(l) === i).slice(-MAX_KEPT);
  writeFileSync(f, keep.join("\n") + "\n");
  return fresh.length;
}

export function loadLessons(src: string, base = ".factory/lessons"): string {
  const f = store(src, base);
  if (!existsSync(f)) return "";
  const ls = readFileSync(f, "utf8").split("\n").filter((l) => l.startsWith("- ")).slice(-MAX_SHOWN);
  return ls.length ? `\n\nLessons from earlier runs on this repository (avoid repeating these):\n${ls.join("\n")}\n` : "";
}
