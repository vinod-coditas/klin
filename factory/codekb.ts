import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { profile, walk } from "./scout.ts";
import type { FileInfo } from "./scout.ts";

// Persistent, deterministic code knowledge base for brownfield work: who imports whom, what each file exports, which tests cover
// which source, which source nothing tests, and which files change most. Cached by a hash of the code, so it is rebuilt only when
// the code changed. Agents get it in their prompt next to the profile, so they start from a map and not from `ls`.
const isTest = (p: string) => /(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.\w+$/.test(p) || /(^|\/)test_\w+\.py$/.test(p);
const TRY = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", "/index.ts", "/index.js", "/__init__.py"];

function importsOf(f: FileInfo, all: Set<string>): string[] {
  const out = new Set<string>();
  const add = (spec: string) => { const base = posix.normalize(posix.join(posix.dirname(f.path), spec)); const hit = TRY.map((e) => base + e).find((c) => all.has(c)); if (hit && hit !== f.path) out.add(hit); };
  if (f.ext === ".py") {
    for (const m of f.raw.matchAll(/^\s*from\s+([\w.]+)\s+import|^\s*import\s+([\w.]+)/gm)) {
      const dotted = m[1] ?? m[2];
      if (dotted.startsWith(".")) add("./" + dotted.replace(/^\.+/, "").replace(/\./g, "/"));
      else { const p = dotted.replace(/\./g, "/"); const hit = TRY.map((e) => p + e).find((c) => all.has(c)); if (hit && hit !== f.path) out.add(hit); }
    }
  } else for (const m of f.raw.matchAll(/(?:from|import|require)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) add(m[1]);
  return [...out];
}

function exportsOf(f: FileInfo): string[] {
  const names = f.ext === ".py"
    ? [...f.text.matchAll(/^(?:def|class)\s+([A-Za-z]\w*)/gm)].map((m) => m[1])
    : [...f.text.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|class|interface|type|enum)\s+(\w+)/g)].map((m) => m[1]);
  return [...new Set(names)];
}

function hotFiles(root: string): string[] {
  if (!existsSync(join(root, ".git"))) return [];
  const r = spawnSync("git", ["-C", root, "log", "--since=1 year ago", "--name-only", "--pretty=format:"], { encoding: "utf8", timeout: 10_000 });
  if (r.status !== 0) return [];
  const n = new Map<string, number>();
  for (const l of r.stdout.split("\n").filter(Boolean)) n.set(l, (n.get(l) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([p, c]) => `${p} (${c} commits)`);
}

export function buildKb(root: string, max = 7000): string {
  const files = walk(root);
  const all = new Set(files.map((f) => f.path));
  const src = files.filter((f) => !isTest(f.path)), tests = files.filter((f) => isTest(f.path));
  const deps = new Map(files.map((f) => [f.path, importsOf(f, all)]));
  const fanIn = new Map<string, string[]>();
  for (const [p, ds] of deps) for (const d of ds) fanIn.set(d, [...(fanIn.get(d) ?? []), p]);

  const out: string[] = ["# Code map (generated; use it to find the right file fast, then read the file)", ""];
  const pkg = (() => { try { return JSON.parse(readFileSync(join(root, "package.json"), "utf8").replace(/^﻿/, "")); } catch { return undefined; } })();
  const entries = [pkg?.main, ...(typeof pkg?.bin === "string" ? [pkg.bin] : Object.values(pkg?.bin ?? {})), ...src.map((f) => f.path).filter((p) => /(^|\/)(index|main|cli|app|server|__main__)\.\w+$/.test(p))].filter(Boolean);
  if (entries.length) out.push(`**Entry points:** ${[...new Set(entries)].slice(0, 8).join(", ")}`);

  const hubs = [...fanIn].filter(([p]) => !isTest(p)).sort((a, b) => b[1].length - a[1].length).slice(0, 6);
  if (hubs.length) out.push(`**Most depended-on (change with care):** ${hubs.map(([p, d]) => `${p} (${d.length} importers)`).join(", ")}`);

  const covered = new Set<string>();
  const testMap = tests.map((t) => { const s = (deps.get(t.path) ?? []).filter((d) => !isTest(d)); s.forEach((x) => covered.add(x)); return `${t.path} -> ${s.join(", ") || "(no source imports)"}`; });
  const untested = src.map((f) => f.path).filter((p) => !covered.has(p) && exportsOf(files.find((f) => f.path === p)!).length);
  const hot = hotFiles(root);
  if (hot.length) out.push(`**Changed most in the last year:** ${hot.join(", ")}`);
  out.push(`**Tests -> source they exercise:**`, ...(testMap.length ? testMap.map((l) => `- ${l}`) : ["- no tests found"]));
  if (untested.length) out.push(`**Source files no test imports directly (a change here may have no safety net):** ${untested.slice(0, 15).join(", ")}${untested.length > 15 ? `, +${untested.length - 15} more` : ""}`);

  out.push("", "**Modules** (exports; imports; imported by):");
  const order = src.slice().sort((a, b) => (fanIn.get(b.path)?.length ?? 0) - (fanIn.get(a.path)?.length ?? 0));
  const lines: string[] = [];
  for (const f of order) {
    const ex = exportsOf(f), im = deps.get(f.path) ?? [], by = fanIn.get(f.path) ?? [];
    lines.push(`- \`${f.path}\`: exports ${ex.slice(0, 10).join(", ") || "(none)"}${ex.length > 10 ? ", ..." : ""}; imports ${im.join(", ") || "-"}; imported by ${by.slice(0, 6).join(", ") || "-"}${by.length > 6 ? ", ..." : ""}`);
  }
  let used = out.join("\n").length;
  let shown = 0;
  for (const l of lines) { if (used + l.length > max) break; out.push(l); used += l.length + 1; shown++; }
  if (shown < lines.length) out.push(`- ... ${lines.length - shown} more modules not shown (list the folder to see them)`);
  return out.join("\n") + "\n";
}

// profile + code map, cached on disk by a hash of the code (the cache is rebuilt only when a file changed)
export function knowledge(root: string, cacheDir = ".factory/codekb"): string {
  const files = walk(root);
  const fp = createHash("sha1").update(files.map((f) => f.path + "\0" + f.raw).sort().join("\n")).digest("hex").slice(0, 16);
  const cache = resolve(cacheDir, `${fp}.md`);
  try { return readFileSync(cache, "utf8"); } catch { /* not cached yet */ }
  const text = `${profile(root)}\n${buildKb(root)}`;
  try { mkdirSync(dirname(cache), { recursive: true }); writeFileSync(cache, text); } catch { /* a read-only cache dir must not stop a run */ }
  return text;
}
