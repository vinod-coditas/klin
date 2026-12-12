import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const SKIP = new Set([".factory", ".opencode"]); // harness and scratch: top level only
const SKIP_ANYWHERE = new Set(["node_modules", ".git"]); // at any depth: a workspace has apps/*/node_modules, whose pnpm links point at other packages

// path (posix, relative) -> sha1 of content
export function snapshotFiles(dir: string, rel = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if ((!rel && SKIP.has(e.name)) || SKIP_ANYWHERE.has(e.name) || e.isSymbolicLink()) continue; // links are never followed or read
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) for (const [k, v] of snapshotFiles(dir, p)) out.set(k, v);
    else out.set(p, createHash("sha1").update(readFileSync(join(dir, p))).digest("hex"));
  }
  return out;
}

export function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const all = new Set([...before.keys(), ...after.keys()]);
  return [...all].filter((p) => before.get(p) !== after.get(p)).sort();
}

// Sensor: every changed path must satisfy `allowed`. Returns the offending paths.
export const violations = (changed: string[], allowed: (p: string) => boolean) => changed.filter((p) => !allowed(p));

// Put `dir` back to the `saved` copy for every changed path outside `keep` prefixes.
export function restore(savedDir: string, dir: string, changed: string[], keep: string[]): void {
  for (const p of changed) {
    if (keep.some((k) => p.startsWith(k))) continue;
    const src = join(savedDir, p);
    const dst = join(dir, p);
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst);
    } else rmSync(dst, { force: true });
  }
}
