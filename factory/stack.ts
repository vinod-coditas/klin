import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { changeSet } from "./pr.ts";
import type { Finding } from "./review.ts";

// Stack standards checked mechanically: a change may not introduce an import (or a dependency) of a library that standards/stack.json
// forbids. "Introduce" means present in the new code and not in the original file, so old brownfield code is never blamed.
// package: the UI kit's npm name (UI-1); host: the login provider's host (AUTH-1). No company name lives in code or in stack.json: the UI package is
// FOUND in the project's own dependencies (a name ending in "sunset-ui", or FACTORY_UI_PACKAGE), and the login host comes from FACTORY_AUTH_HOST.
export interface StackRule { id: string; area: string; use: string; package: string | null; host?: string; forbid: string[]; reason: string }

export function loadStack(path = "standards/stack.json"): StackRule[] {
  try { return (JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")).rules ?? []) as StackRule[]; } catch { return []; }
}

const UI_PKG = /(^|\/)sunset-ui$/;
// The Sunset UI package this project actually depends on (root and workspace packages one level down), or undefined.
export function uiPackage(dir: string): string | undefined {
  const env = process.env.FACTORY_UI_PACKAGE?.trim();
  if (env) return env;
  const dirs = ["."];
  for (const base of ["apps", "packages"]) try { for (const d of readdirSync(resolve(dir, base))) dirs.push(`${base}/${d}`); } catch { /* none */ }
  for (const d of dirs) {
    try {
      const j = JSON.parse(readFileSync(resolve(dir, d, "package.json"), "utf8").replace(/^\uFEFF/, ""));
      const hit = Object.keys({ ...j.dependencies, ...j.devDependencies }).find((n) => UI_PKG.test(n));
      if (hit) return hit;
    } catch { /* no package.json here */ }
  }
  return undefined;
}
// Where the installed package keeps the rules written for AI tools (they ship inside the package; nothing is fetched).
export const uiDocs = (dir: string, pkg: string): string | undefined => {
  for (const d of [".", ...["apps", "packages"].flatMap((b) => { try { return readdirSync(resolve(dir, b)).map((x) => `${b}/${x}`); } catch { return []; } })]) {
    const p = `${d}/node_modules/${pkg}/agents`;
    if (existsSync(resolve(dir, p, "rules.md"))) return p;
  }
  return undefined;
};
// stack.json rules with the project-specific values filled in.
export function resolveRules(rules: StackRule[], dir: string): StackRule[] {
  const pkg = uiPackage(dir), host = process.env.FACTORY_AUTH_HOST?.trim();
  return rules.map((r) => r.id === "UI-1" && !r.package && pkg ? { ...r, package: pkg } : r.id === "AUTH-1" && !r.host && host ? { ...r, host } : r);
}

const CODE = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"]);
const specs = (text: string): Set<string> => new Set([...text.matchAll(/(?:from|import|require)\s*\(?\s*["']([^"'./][^"']*)["']/g)].map((m) => m[1]));
const read = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const deps = (text: string): Set<string> => { try { const j = JSON.parse(text); return new Set(Object.keys({ ...j.dependencies, ...j.devDependencies })); } catch { return new Set(); } };

// Names a file imports from Sunset UI (main entry or a per-component entry point).
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
const sunsetNames = (text: string, pkg: string): string[] => [...text.matchAll(new RegExp(`import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s+from\\s+["']${esc(pkg)}(?:\\/[\\w-]+)?["']`, "g"))]
  .flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!.trim()).filter((n) => /^[A-Z]\w*$/.test(n)));
// A Sunset component carrying className, style, asChild or render: the library drops these props, so using them is always a mistake.
// Exceptions from Sunset's rules.md: three components accept these props on purpose.
const UNSEALED = new Set(["HoverCardTrigger", "ContextMenuTrigger", "InputGroupButton"]);
const sealBreaks = (text: string, pkg: string): number => sunsetNames(text, pkg).filter((name) => !UNSEALED.has(name)).reduce((n, name) =>
  n + (text.match(new RegExp(`<${name}\\b(?:[^>{}]|\\{[^{}]*\\})*?\\s(?:className|style|asChild|render)(?=[=\\s/>])`, "g")) ?? []).length, 0);

// Rules about what the code says, not only what it imports (Potato and Sunset UI standards).
export function contentFindings(file: string, old: string, now: string, rules: StackRule[] = loadStack()): Finding[] {
  const out: Finding[] = [];
  const sunsetPkg = rules.find((r) => r.id === "UI-1")?.package ?? undefined;
  const potatoHost = rules.find((r) => r.id === "AUTH-1")?.host;
  const add = (severity: Finding["severity"], category: string, message: string, fix: string) => out.push({ severity, category, file, message, fix });
  if (sunsetPkg && sealBreaks(now, sunsetPkg) > sealBreaks(old, sunsetPkg)) add("major", "standards", "UI-2: a Sunset UI component is given className, style, asChild or render; Sunset drops these props, so the styling never applies.", "Remove the prop; wrap the component in your own element for layout, or use Page, Section, Grid, Stack.");
  const pub = /\b(?:NEXT_PUBLIC|VITE|REACT_APP)_\w*SECRET\w*/g;
  if ((now.match(pub) ?? []).length > (old.match(pub) ?? []).length) add("blocker", "security", "AUTH-3: a client secret is exposed through a browser-visible environment variable (NEXT_PUBLIC_, VITE_ or REACT_APP_).", "Keep client_secret in backend-only configuration and run the code-for-token exchange on the server.");
  if (potatoHost && new RegExp(esc(potatoHost)).test(now) && /response_type/.test(now)) {
    if (!/code_challenge/.test(now)) add("major", "security", "AUTH-1: a Potato authorization request is built without a PKCE code_challenge (S256), which Potato requires.", "Generate a code_verifier, send its SHA-256 code_challenge with code_challenge_method=S256, and keep the verifier on the server.");
    if (!/\bstate\b/.test(now)) add("major", "security", "AUTH-2: a Potato authorization request is built without a state value, so the callback cannot be checked against CSRF.", "Send a random state and verify it on the callback before exchanging the code.");
  }
  return out;
}

export function stackFindings(src: string, work: string, rules = loadStack()): Finding[] {
  if (!rules.length) return [];
  rules = resolveRules(rules, work);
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
      out.push(...contentFindings(f, old, now, rules));
    }
  }
  return out;
}
