import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// What the factory learns about a project's stack by reading it: workspace packages, package manager, test runner, the environment the project documents
// in .env.example, the database it needs, and the shared packages that must be built first. Nothing is configured by hand; every command built from
// this is something the repo already has (its scripts, its lockfile).
export interface Pkg { dir: string; name: string; scripts: Record<string, string>; deps: Record<string, string>; raw: Record<string, any> } // dir relative to the project, "." = root
export interface Stack {
  pm: "pnpm" | "yarn" | "npm";
  workspace: boolean;
  packages: Pkg[];          // workspace packages (empty for a single-package project)
  vitest: string[];         // package dirs whose tests run with vitest
  libs: Pkg[];              // packages other packages depend on (workspace:) that have a build script: built before type check, tests and start
  env: Record<string, string>;
  db?: { url: string; init?: string };
  migrate?: string;
}

const SKIP = new Set(["node_modules", "dist", "build", ".git", ".factory", ".next", "coverage"]);
const readJson = (p: string): Record<string, any> | undefined => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")); } catch { return undefined; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

function readPkg(root: string, dir: string): Pkg | undefined {
  const j = readJson(join(root, dir, "package.json"));
  return j ? { dir, name: String(j.name ?? dir), scripts: j.scripts ?? {}, deps: { ...j.dependencies, ...j.devDependencies }, raw: j } : undefined;
}

function workspaceGlobs(root: string, rootPkg: Pkg | undefined): string[] {
  const y = join(root, "pnpm-workspace.yaml");
  if (existsSync(y)) return [...readFileSync(y, "utf8").matchAll(/^\s*-\s*["']?([^"'\s#]+)["']?/gm)].map((m) => m[1]);
  const w = rootPkg?.raw.workspaces as string[] | { packages?: string[] } | undefined;
  return Array.isArray(w) ? w : w?.packages ?? [];
}

export function workspacePackages(root: string, rootPkg: Pkg | undefined): Pkg[] {
  const out: Pkg[] = [];
  for (const g of workspaceGlobs(root, rootPkg)) {
    if (g.startsWith("!") || g.includes("..") || g.startsWith("/")) continue;
    const base = g.replace(/\/\*{1,2}$/, "");
    if (base.includes("*")) continue; // ponytail: only "dir/*" and plain dirs; patterns like "a/*/b" are not expanded
    const dirs = base === g ? [base] : isDir(join(root, base)) ? readdirSync(join(root, base)).filter((d) => !SKIP.has(d)).map((d) => `${base}/${d}`) : [];
    for (const d of dirs) { const p = readPkg(root, d); if (p && !out.some((o) => o.dir === p.dir)) out.push(p); }
  }
  return out;
}

// KEY=value lines of .env.example: documented development defaults (never real secrets), so tests and the app start with the settings the repo expects.
export function envExample(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of readFileSync(join(root, ".env.example"), "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && !line.trim().startsWith("#")) { const v = m[2].replace(/^(["'])(.*)\1$/, "$2"); if (v) out[m[1]] = v; }
    }
  } catch { /* none */ }
  return out;
}

function dbFrom(root: string, env: Record<string, string>): Stack["db"] {
  const url = Object.values(env).find((v) => /^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1)(:\d+)?\/\w+/.test(v));
  if (!url) return undefined;
  let init: string | undefined;
  for (const f of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    try {
      const m = /(\.\/[^\s:"']+\.sql)\s*:\s*\/docker-entrypoint-initdb\.d/.exec(readFileSync(join(root, f), "utf8"));
      if (m && !m[1].includes("..")) { init = m[1].slice(2); break; }
    } catch { /* no compose file */ }
  }
  return { url, init };
}

export function detectStack(root: string): Stack {
  const rootPkg = readPkg(root, ".");
  const declared = /^(pnpm|yarn)@/.exec(String(rootPkg?.raw.packageManager ?? ""))?.[1];
  const pm = existsSync(join(root, "pnpm-lock.yaml")) || existsSync(join(root, "pnpm-workspace.yaml")) || declared === "pnpm" ? "pnpm"
    : existsSync(join(root, "yarn.lock")) || declared === "yarn" ? "yarn" : "npm";
  const packages = workspacePackages(root, rootPkg);
  const withTests = [...(rootPkg ? [rootPkg] : []), ...packages];
  const vitest = withTests.filter((p) => "vitest" in p.deps).map((p) => p.dir);
  const names = new Set(packages.map((p) => p.name));
  const used = new Set(packages.flatMap((p) => Object.entries(p.deps).filter(([n, v]) => names.has(n) && /^workspace:/.test(v)).map(([n]) => n)));
  const env = envExample(root);
  return {
    pm, workspace: packages.length > 0, packages, vitest, libs: packages.filter((p) => used.has(p.name) && p.scripts.build), env, db: dbFrom(root, env),
    migrate: rootPkg?.scripts["db:migrate"] ? `${pm} run db:migrate` : undefined,
  };
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const buildCmd = (st: Stack, p: Pkg): string => st.pm === "pnpm" ? `pnpm --filter ${q(p.name)} run build` : st.pm === "yarn" ? `yarn workspace ${q(p.name)} run build` : `npm run build -w ${q(p.dir)}`;
// Sourced (". file"), not run: the environment variables it sets must stay in the shell that runs the tests or the app.
export const prep = (mode: "libs" | "full" | "app"): string => `PREP_MODE=${mode} . ./.factory/prep.sh`;
export const needsPrep = (st: Stack): boolean => st.libs.length > 0 || !!st.db || Object.keys(st.env).length > 0;

// .factory/prep.sh <mode>, rewritten before every run. libs: build the shared packages. full: env + database + libs. app: full + migrations.
// The database starts once per container (marker file), inside that container: containers cannot reach each other.
export function writePrep(root: string, st: Stack = detectStack(root)): void {
  const L = ["#!/bin/sh", "# generated by the factory before every run; do not edit. Sourced with PREP_MODE=libs|full|app (see prep() in workspace.ts)", 'mode="${PREP_MODE:-libs}"',
    ...Object.entries(st.env).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map(([k, v]) => `export ${k}=${q(v)}`)];
  if (st.db) L.push(`if [ "$mode" != libs ] && [ ! -f /tmp/factory-db.up ]; then factory-db start ${q(st.db.url)}${st.db.init ? " " + q(st.db.init) : ""} && touch /tmp/factory-db.up || return 1; fi`);
  for (const p of st.libs) { const log = `/tmp/build-${p.dir.replace(/\W/g, "_")}.log`; L.push(`${buildCmd(st, p)} >${log} 2>&1 || { cat ${log}; return 1; }`); }
  if (st.migrate) L.push(`if [ "$mode" = app ]; then ${st.migrate} >/tmp/migrate.log 2>&1 || { cat /tmp/migrate.log; return 1; }; fi`);
  mkdirSync(resolve(root, ".factory"), { recursive: true });
  writeFileSync(resolve(root, ".factory", "prep.sh"), L.join("\n") + "\n");
}

// Dependencies live in Docker volumes, not in the project folder: one per package dir, named by a hash of everything that decides what gets installed.
// An unchanged lockfile means the same volumes next run, so the install is skipped (see installScript in checks.ts).
export function depsKey(root: string, st: Stack = detectStack(root)): string {
  const h = createHash("sha1").update(st.pm);
  for (const f of ["pnpm-lock.yaml", "yarn.lock", "package-lock.json", ".npmrc", "package.json", ...st.packages.map((p) => `${p.dir}/package.json`)]) {
    try { h.update(f).update(readFileSync(join(root, f))); } catch { /* absent */ }
  }
  return h.digest("hex").slice(0, 12);
}
export function writeDeps(root: string, st: Stack = detectStack(root)): void {
  if (!existsSync(join(root, "package.json"))) return;
  mkdirSync(resolve(root, ".factory"), { recursive: true });
  writeFileSync(resolve(root, ".factory", "deps.json"), JSON.stringify({ key: depsKey(root, st), dirs: [".", ...st.packages.map((p) => p.dir)] }));
}

const TEST_FILE = /\.(test|spec)\.[cm]?[tj]sx?$/;
function* walk(root: string, dir: string, depth = 0): Generator<string> {
  if (depth > 6) return;
  let names: string[] = [];
  try { names = readdirSync(join(root, dir)); } catch { return; }
  for (const n of names) {
    if (SKIP.has(n)) continue;
    const rel = dir === "." ? n : `${dir}/${n}`;
    if (isDir(join(root, rel))) yield* walk(root, rel, depth + 1); else if (TEST_FILE.test(n)) yield rel;
  }
}
// Folders where a package's tests already live (a new test goes next to them, where the runner's include pattern finds it).
export function testFolders(root: string, pkgDir: string): string[] {
  const dirs = new Set<string>();
  for (const f of walk(root, pkgDir)) dirs.add(f.slice(0, f.lastIndexOf("/")));
  return [...dirs].slice(0, 3);
}

// Wording for the prompts. A plain node-test project keeps the old, exact wording.
export function stackVars(root: string, st: Stack = detectStack(root)): { testCmd: string; testFileRule: string; testPlace: string; stackNote: string } {
  if (!st.vitest.length) return { testCmd: "`node --experimental-strip-types --test test/*.test.ts`", testFileRule: "`test/<id>.test.ts`", testPlace: "under `test/`", stackNote: "" };
  const exec = st.pm === "pnpm" ? "pnpm exec" : st.pm === "yarn" ? "yarn" : "npx --no-install";
  const ex = st.vitest.map((d) => testFolders(root, d)[0]).filter(Boolean).map((f) => `${f}/`).join(", ");
  const where = `in the folder where that package's tests already live${ex ? ` (${ex})` : ""}`;
  return {
    testCmd: `\`${prep("full")} && cd <package> && ${exec} vitest run [file]\` (one package at a time; <package> is one of: ${st.vitest.join(", ")}. The prep step builds the shared packages and starts the test database)`,
    testFileRule: `\`<id>.test.ts\` (\`.test.tsx\` for React components) ${where}, in the package the unit belongs to`,
    testPlace: where,
    stackNote: `\nThis is a ${st.workspace ? `${st.pm} workspace` : "project"} whose tests run with vitest. ${st.libs.length ? `Shared packages (${st.libs.map((l) => l.dir).join(", ")}) are built by the prep step, so changes there are picked up by the next run. ` : ""}${st.db ? "API tests need PostgreSQL; the prep step starts one. " : ""}Look at an existing test in the package first and copy its style.\n`,
  };
}
