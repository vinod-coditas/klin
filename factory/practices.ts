import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { walk } from "./scout.ts";
import type { FileInfo } from "./scout.ts";
import { ask } from "./human.ts";

// Practices discovery: measure how the repo actually writes code, turn what is consistent into rules agents must follow.
// Every candidate carries its evidence (n of m files). Clear (>=90%) rules are adopted; doubtful (60-90%) ones go to a human;
// anything weaker is not a convention. Rules are stored per repo, so they only apply to runs on that repo.
export interface Candidate { id: string; rule: string; n: number; of: number; share: number }
export type Verdict = "clear" | "doubtful" | "none";

const CLEAR = 0.9, DOUBTFUL = 0.6, MIN_FILES = 3;
const isTest = (p: string) => /(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.\w+$/.test(p) || /(^|\/)test_\w+\.py$/.test(p);
export const verdict = (c: Candidate): Verdict => (c.share >= CLEAR ? "clear" : c.share >= DOUBTFUL ? "doubtful" : "none");

// the most common value among files, as a candidate: "rule text" with its share
function modal(id: string, files: FileInfo[], pick: (f: FileInfo) => string | undefined, say: (v: string) => string): Candidate | undefined {
  const votes = new Map<string, number>();
  let of = 0;
  for (const f of files) { const v = pick(f); if (v === undefined) continue; of++; votes.set(v, (votes.get(v) ?? 0) + 1); }
  if (of < MIN_FILES) return undefined;
  const [v, n] = [...votes].sort((a, b) => b[1] - a[1])[0];
  return { id, rule: say(v), n, of, share: n / of };
}

const indentUnit = (f: FileInfo): string | undefined => {
  const ls = f.raw.split("\n").filter((l) => /^[ \t]+\S/.test(l));
  if (ls.length < 3) return undefined;
  if (ls.filter((l) => l.startsWith("\t")).length > ls.length / 2) return "tabs";
  const sp = ls.map((l) => /^ */.exec(l)![0].length).filter((n) => n > 0);
  return sp.length ? `${Math.min(...sp)} spaces` : undefined;
};
const style = (b: string) => /^[a-z0-9]+(-[a-z0-9]+)+$/.test(b) ? "kebab-case" : /^[a-z0-9]+(_[a-z0-9]+)+$/.test(b) ? "snake_case" : /^[A-Z][A-Za-z0-9]*$/.test(b) ? "PascalCase" : /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(b) ? "camelCase" : undefined;

export function discover(root: string): Candidate[] {
  const all = walk(root);
  const src = all.filter((f) => !isTest(f.path)), tests = all.filter((f) => isTest(f.path));
  const js = src.filter((f) => /^\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f.ext));
  const out: (Candidate | undefined)[] = [
    modal("indent", src, indentUnit, (v) => `Indent with ${v}.`),
    modal("quotes", js, (f) => { const d = (f.raw.match(/from\s+"/g) ?? []).length, s = (f.raw.match(/from\s+'/g) ?? []).length; return d + s ? (d >= s ? "double" : "single") : undefined; }, (v) => `Use ${v} quotes for strings and imports.`),
    modal("semicolons", js, (f) => { const st = f.text.split("\n").filter((l) => /^\s*(const|let|var|return|import|throw)\b/.test(l) && !/[{(\[,]\s*$/.test(l)); return st.length >= 3 ? (st.filter((l) => /;\s*$/.test(l)).length > st.length / 2 ? "end statements with semicolons" : "omit semicolons") : undefined; }, (v) => `${v[0].toUpperCase()}${v.slice(1)}.`),
    modal("import-ext", js.filter((f) => /from\s+["']\.\.?\//.test(f.raw)), (f) => (/from\s+["']\.\.?\/[^"']+\.(ts|js|mjs)["']/.test(f.raw) ? "include" : "omit"), (v) => `Relative imports ${v} the file extension.`),
    modal("file-names", src, (f) => style(f.path.split("/").pop()!.replace(/\.[^.]+$/, "")), (v) => `Name source files in ${v}.`),
    modal("exports", js, (f) => { const d = /\bexport\s+default\b/.test(f.text), n = /\bexport\s+(function|const|class|interface|type)\b/.test(f.text); return d === n ? undefined : d ? "default" : "named"; }, (v) => `Use ${v} exports.`),
    modal("console", js, (f) => (/\bconsole\.(log|debug)\b/.test(f.text) ? "uses" : "clean"), (v) => (v === "clean" ? "Do not leave console.log/console.debug in source files." : "Source files print with console.log.")),
    modal("async", js, (f) => { const a = /\bawait\b/.test(f.text), t = /\.then\(/.test(f.text); return a === t ? undefined : a ? "async/await" : "promise chains"; }, (v) => `Use ${v} for asynchronous code.`),
    modal("test-location", tests, (f) => (/^(tests?|__tests__)\//.test(f.path) ? "in a top-level test folder" : "next to the source"), (v) => `Put tests ${v}.`),
    modal("test-names", tests, (f) => (/\.spec\./.test(f.path) ? ".spec" : /\.test\./.test(f.path) ? ".test" : "test_ prefix"), (v) => `Name test files with the ${v} marker.`),
  ];
  return out.filter((c): c is Candidate => !!c && verdict(c) !== "none").sort((a, b) => b.share - a.share);
}

const key = (dir: string) => createHash("sha1").update(resolve(dir)).digest("hex").slice(0, 10);
const store = (dir: string, base: string) => resolve(base, `${key(dir)}.md`);

export interface Adoption { adopted: Candidate[]; confirmed: Candidate[]; unconfirmed: Candidate[] }

// Clear rules are adopted; doubtful ones are asked (CLI). No human (auto or no terminal) means doubtful stays unconfirmed, never guessed.
export async function adopt(dir: string, o: { auto: boolean; base?: string; askFn?: typeof ask }): Promise<Adoption & { file: string; asked: string }> {
  const base = o.base ?? ".factory/practices";
  const cands = discover(dir);
  const adopted = cands.filter((c) => verdict(c) === "clear");
  const doubtful = cands.filter((c) => verdict(c) === "doubtful");
  const confirmed: Candidate[] = [];
  let unconfirmed = doubtful;
  let asked = "none needed";
  if (doubtful.length) {
    const qs = doubtful.map((c) => `${c.rule} (found in ${c.n} of ${c.of} files, ${Math.round(c.share * 100)}%). Is this a real project rule agents must follow? Answer y or n.`);
    const a = await (o.askFn ?? ask)(o.auto, qs);
    asked = a.mode;
    if (a.mode === "human" && a.answers) {
      doubtful.forEach((c, i) => (/^y/i.test(a.answers![i] ?? "") ? confirmed.push(c) : undefined));
      unconfirmed = doubtful.filter((c) => !confirmed.includes(c));
    }
  }
  const rules = [...adopted, ...confirmed];
  mkdirSync(base, { recursive: true });
  const file = store(dir, base);
  const line = (c: Candidate) => `- PRAC-${c.id}: ${c.rule} (evidence: ${c.n} of ${c.of} files)`;
  writeFileSync(file, [`<!-- practices discovered in ${resolve(dir)} -->`, ...rules.map(line), ...(unconfirmed.length ? ["", "<!-- not adopted (no human answer or answered no): -->", ...unconfirmed.map((c) => `<!-- ${line(c)} -->`)] : [])].join("\n") + "\n");
  return { adopted, confirmed, unconfirmed, file, asked };
}

// Rules for a repo as prompt text; empty when `practices` was never run for it.
export function loadPractices(dir: string, base = ".factory/practices"): string {
  const f = store(dir, base);
  if (!existsSync(f)) return "";
  const rules = readFileSync(f, "utf8").split("\n").filter((l) => l.startsWith("- PRAC-"));
  return rules.length ? `\n\nHow this repository's code is written (discovered from the code; follow it, cite the ID if you deviate):\n${rules.join("\n")}\n` : "";
}
