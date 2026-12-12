import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runCheck, runInstall } from "./checks.ts";
import { readJson, step } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";
import type { Task } from "./router.ts";
import { validUi } from "./uitest.ts";
import { detectStack, needsPrep, prep, writeDeps } from "./workspace.ts";
import type { Stack } from "./workspace.ts";
import type { UiConfig } from "./uitest.ts";

// The factory works out by itself how to install and start the project it was pointed at; nobody writes config first.
// 1. Detect from the repo (package manager, start script, port). 2. Install dependencies if they are missing. 3. Really start it in the sandbox
// and see whether the URL answers. 4. If detection failed or the start did not answer, a read-only agent proposes a command, and that is verified
// the same way. Only an app that was seen answering becomes `task.ui` (used by browser tests and the "does it start" check). Explicit
// task.json / factory.json settings always win and are never second-guessed.
export interface Detected { install?: string; ui?: UiConfig; hasScript?: boolean; notes: string[] } // hasScript: a start script exists (so there is something worth asking the scout about)

const PORT_FLAG = /(?:--port[= ]|\s-p[= ]?|\bPORT=)(\d{2,5})\b/;
// Dev-server frameworks and their default ports; the real start decides whether a guess is right.
const FRAMEWORKS: { dep: string; port: number }[] = [
  { dep: "vite", port: 5173 }, { dep: "@sveltejs/kit", port: 5173 }, { dep: "next", port: 3000 }, { dep: "nuxt", port: 3000 },
  { dep: "react-scripts", port: 3000 }, { dep: "astro", port: 4321 }, { dep: "@angular/cli", port: 4200 }, { dep: "@nestjs/core", port: 3000 },
  { dep: "express", port: 3000 }, { dep: "fastify", port: 3000 }, { dep: "koa", port: 3000 }, { dep: "@hapi/hapi", port: 3000 },
];

// In a workspace the root has no framework; the URL to wait for is the web app (a browser-facing framework) if there is one, else the API.
const SERVERS = ["express", "fastify", "koa", "@hapi/hapi", "@nestjs/core"];
function workspacePort(st: Stack): number | undefined {
  const found = st.packages.flatMap((p) => FRAMEWORKS.filter((f) => f.dep in p.deps).map((f) => ({ f, p })));
  const pick = found.find((x) => !SERVERS.includes(x.f.dep)) ?? found[0];
  if (!pick) return undefined;
  const own = Object.values(pick.p.scripts).map((t) => Number(PORT_FLAG.exec(t)?.[1])).find(Boolean);
  return own || (SERVERS.includes(pick.f.dep) ? Number(st.env.PORT) || pick.f.port : pick.f.port);
}

export function detectApp(dir: string): Detected {
  const notes: string[] = [];
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; workspaces?: unknown; packageManager?: string };
  try { pkg = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8").replace(/^﻿/, "")); } catch { return { notes: ["no package.json: not a Node project, nothing to install or start"] }; }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const scripts = pkg.scripts ?? {};
  const declared = /^(pnpm|yarn)@/.exec(pkg.packageManager ?? "")?.[1];
  const pm = existsSync(resolve(dir, "pnpm-lock.yaml")) || existsSync(resolve(dir, "pnpm-workspace.yaml")) || declared === "pnpm" ? "pnpm" : existsSync(resolve(dir, "yarn.lock")) || declared === "yarn" ? "yarn" : "npm";
  // corepack ships with Node: no global install, no root; it downloads the pinned pnpm/yarn through the proxy
  const run = pm === "npm" ? "npm" : `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack ${pm}`;
  let install: string | undefined;
  // A workspace root lists no dependencies itself (they live in apps/* and packages/*), so a lockfile or a workspace file also means "install".
  const lockfile = ["pnpm-lock.yaml", "yarn.lock", "package-lock.json"].some((f) => existsSync(resolve(dir, f)));
  const workspace = !!pkg.workspaces || existsSync(resolve(dir, "pnpm-workspace.yaml"));
  if (Object.keys(deps).length || lockfile || workspace) { // whether it was installed before is decided in the install script, by a marker inside the dependency volume
    install = pm === "npm" ? (existsSync(resolve(dir, "package-lock.json")) ? "npm ci" : "npm install") : `${run} install${lockfile ? " --frozen-lockfile" : ""}`;
  }
  const st = detectStack(dir);
  const framework = FRAMEWORKS.find((f) => f.dep in deps || new RegExp(`\\b${f.dep.replace(/[@/]/g, ".")}\\b`).test(Object.values(scripts).join(" ")));
  const script = (scripts.dev && framework && !["express", "fastify", "koa", "@hapi/hapi"].includes(framework.dep) ? "dev" : undefined) ?? (scripts.start ? "start" : scripts.dev ? "dev" : scripts.serve ? "serve" : undefined);
  if (!script) { notes.push("no dev/start script in package.json"); return { install, notes }; }
  const text = scripts[script];
  const port = Number(PORT_FLAG.exec(text)?.[1]) || framework?.port || (st.workspace ? workspacePort(st) : undefined);
  if (!port) { notes.push(`start script "${script}" found but no port could be worked out`); return { install, hasScript: true, notes }; }
  // a workspace needs its environment (.env.example values, database, migrations, shared packages) before the root script can start the apps
  const command = `${st.workspace && needsPrep(st) ? `${prep("app")} && ` : ""}${run} run ${script}`;
  return { install, hasScript: true, ui: { command, url: `http://localhost:${port}` }, notes };
}

export interface AppOps {
  install(cmd: string): { ok: boolean; output: string };
  start(ui: UiConfig): { ok: boolean; output: string };
  probe(): UiConfig | undefined;
}

// Mutates `task`: sets task.ui when an app was seen answering. Returns an error only when a needed dependency install failed.
export function prepareApp(task: Task, work: string, o: { resuming: boolean; ops: AppOps; log: (e: Record<string, unknown>) => void }): { error?: string } {
  if (o.resuming) return {}; // the run already did this: node_modules is in the work copy and task.ui in run.json
  const det = detectApp(work);
  writeDeps(work); // before the install: every container of this run mounts the dependency volumes
  const explicit = !!(task.ui || task.checks?.run);
  const install = task.checks?.install ?? det.install;
  if (install) {
    const r = o.ops.install(install);
    o.log({ step: "install", command: install, ok: r.ok, output: r.ok ? undefined : r.output });
    if (!r.ok) return { error: `dependency install failed (\`${install}\`; if the registry host is not allowed, add it to egress.json): ${r.output.slice(-300)}` };
  }
  if (explicit) { o.log({ step: "app-detect", source: "configured" }); return {}; }
  const tried: string[] = [];
  const attempt = (ui: UiConfig | undefined, source: string): boolean => {
    if (!ui) return false;
    const v = o.ops.start(ui);
    o.log({ step: "app-detect", source, command: ui.command, url: ui.url, started: v.ok, output: v.ok ? undefined : v.output.slice(-400) });
    if (v.ok) { task.ui = ui; return true; }
    tried.push(`${ui.command} (${ui.url})`);
    return false;
  };
  if (attempt(det.ui, "detected")) return {};
  // A project with a start script that did not answer (or whose port is unknown) is worth one question to the scout; a library or CLI is not.
  if (det.hasScript && attempt(o.ops.probe(), "probed")) return {};
  o.log({ step: "app-detect", source: "none", notes: det.notes, tried }); // not a server, or it cannot start in the sandbox: no run check, browser units will say so
  return {};
}

export function realOps(c: BaseCtx, profile: string): AppOps {
  return {
    install: (cmd) => runInstall(c.work, cmd),
    start: (ui) => { const r = runCheck(c.work, "run", { run: ui })!; return { ok: r.ok, output: r.output }; },
    probe: () => {
      step(c, "feature", "app-probe", "scout", { profile });
      const j = readJson<{ command?: unknown; url?: unknown }>(resolve(c.work, ".factory", "app.json"));
      return validUi(j) ? { command: j.command, url: j.url } : undefined;
    },
  };
}
