import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { changeSet } from "./pr.ts";
import type { Finding } from "./review.ts";

// Stack standards checked mechanically: a change may not introduce an import (or a dependency) of a library that standards/stack.json
// forbids. "Introduce" means present in the new code and not in the original file, so old brownfield code is never blamed.
export interface StackRule { id: string; area: string; use: string; package: string | null; forbid: string[]; reason: string }

export function loadStack(path = "standards/stack.json"): StackRule[] {
  try { return (JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")).rules ?? []) as StackRule[]; } catch { return []; }
}

const CODE = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"]);
const specs = (text: string): Set<string> => new Set([...text.matchAll(/(?:from|import|require)\s*\(?\s*["']([^"'./][^"']*)["']/g)].map((m) => m[1]));
const read = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const deps = (text: string): Set<string> => { try { const j = JSON.parse(text); return new Set(Object.keys({ ...j.dependencies, ...j.devDependencies })); } catch { return new Set(); } };

// Names a file imports from Sunset UI (main entry or a per-component entry point).
const sunsetNames = (text: string): string[] => [...text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']@MockCompany-ai\/sunset-ui(?:\/[\w-]+)?["']/g)]
  .flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!.trim()).filter((n) => /^[A-Z]\w*$/.test(n)));
// A Sunset component carrying className, style, asChild or render: the library drops these props, so using them is always a mistake.
// Exceptions from Sunset's rules.md: three components accept these props on purpose.
const UNSEALED = new Set(["HoverCardTrigger", "ContextMenuTrigger", "InputGroupButton"]);
const sealBreaks = (text: string): number => sunsetNames(text).filter((name) => !UNSEALED.has(name)).reduce((n, name) =>
  n + (text.match(new RegExp(`<${name}\\b(?:[^>{}]|\\{[^{}]*\\})*?\\s(?:className|style|asChild|render)(?=[=\\s/>])`, "g")) ?? []).length, 0);

// Rules about what the code says, not only what it imports (Potato and Sunset UI standards).
export function contentFindings(file: string, old: string, now: string): Finding[] {
  const out: Finding[] = [];
  const add = (severity: Finding["severity"], category: string, message: string, fix: string) => out.push({ severity, category, file, message, fix });
  if (sealBreaks(now) > sealBreaks(old)) add("major", "standards", "UI-2: a Sunset UI component is given className, style, asChild or render; Sunset drops these props, so the styling never applies.", "Remove the prop; wrap the component in your own element for layout, or use Page, Section, Grid, Stack.");
  const pub = /\b(?:NEXT_PUBLIC|VITE|REACT_APP)_\w*SECRET\w*/g;
  if ((now.match(pub) ?? []).length > (old.match(pub) ?? []).length) add("blocker", "security", "AUTH-3: a client secret is exposed through a browser-visible environment variable (NEXT_PUBLIC_, VITE_ or REACT_APP_).", "Keep client_secret in backend-only configuration and run the code-for-token exchange on the server.");
  if (/potato\.MockCompany\.org/.test(now) && /response_type/.test(now)) {
    if (!/code_challenge/.test(now)) add("major", "security", "AUTH-1: a Potato authorization request is built without a PKCE code_challenge (S256), which Potato requires.", "Generate a code_verifier, send its SHA-256 code_challenge with code_challenge_method=S256, and keep the verifier on the server.");
    if (!/\bstate\b/.test(now)) add("major", "security", "AUTH-2: a Potato authorization request is built without a state value, so the callback cannot be checked against CSRF.", "Send a random state and verify it on the callback before exchanging the code.");
  }
  return out;
}

export function stackFindings(src: string, work: string, rules = loadStack()): Finding[] {
  if (!rules.length) return [];
  const cs = changeSet(src, work);
  const out: Finding[] = [];
  const hit = (name: string, file: string, how: string) => {
    for (const r of rules) if (r.forbid.some((f) => name === f || name.startsWith(f.endsWith("/") ? f : f + "/"))) {
      out.push({ severity: "major", category: "standards", file, message: `${r.id}: ${how} "${name}". ${r.reason}`, fix: `Use ${r.use} instead${r.package ? ` (${r.package})` : ""}; remove "${name}".` });
    }
  };
  for (const f of [...cs.added, ...cs.modified]) {
    if (f.endsWith("package.json")) {
      const before = deps(read(resolve(src, f))); for (const d of deps(read(resolve(work, f)))) if (!before.has(d)) hit(d, f, "adds the dependency");
    } else if (CODE.has(extname(f))) {
      const old = read(resolve(src, f)), now = read(resolve(work, f));
      const before = specs(old); for (const s of specs(now)) if (!before.has(s)) hit(s, f, "imports");
      out.push(...contentFindings(f, old, now));
    }
  }
  return out;
}
