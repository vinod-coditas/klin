import { cpSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dockerRun } from "./sandbox.ts";
import type { Task } from "./router.ts";
import { detectStack, prep, writeDeps, writePrep } from "./workspace.ts";

// Project checks beyond the tests: install, type check, lint, build, and "does the project actually start". They run in the sandbox
// container like everything else (no network, except install, which goes through the egress proxy). The commands come from task.json
// "checks" or are detected from package.json; the factory never invents a command the project does not already have.
export type CheckName = "typecheck" | "lint" | "build" | "run";
export interface ChecksConfig { install?: string; typecheck?: string; lint?: string; build?: string; run?: { command: string; url: string } }
export interface CheckResult { name: CheckName; command: string; ok: boolean; seconds: number; output: string }
export const ALL: CheckName[] = ["typecheck", "lint", "build", "run"];
export const FAST: CheckName[] = ["typecheck", "lint"]; // after every unit; build and run are slower and wait for the final gate

const cmdOk = (c: unknown): boolean => typeof c === "string" && c.length <= 300;
export function validChecks(x: unknown): x is ChecksConfig {
  const c = x as ChecksConfig | undefined;
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  for (const k of ["install", "typecheck", "lint", "build"] as const) if (c[k] !== undefined && !cmdOk(c[k])) return false;
  if (c.run !== undefined && !(cmdOk(c.run.command) && c.run.command.trim() && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?(\/\S*)?$/.test(c.run.url ?? ""))) return false;
  return true;
}

// What to run: task.json "checks" wins (an empty string switches a check off); otherwise the project's own package.json scripts.
// The "run" check uses task.ui (the same app-start command the browser tests need) when "checks.run" is not given.
export function projectChecks(work: string, task: Pick<Task, "checks" | "ui">): ChecksConfig {
  const out: ChecksConfig = {};
  try {
    const pkg = JSON.parse(readFileSync(resolve(work, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const s = pkg.scripts ?? {};
    // the repo's own package manager; a workspace's shared packages are built first (the prep step), or nothing that imports them type-checks
    const st = detectStack(work); writePrep(work, st);
    const run = (n: string) => st.pm === "npm" ? `npm run ${n} --silent` : `${st.pm} run ${n}`, libs = st.libs.length ? `${prep("libs")} && ` : "";
    if (s.typecheck) out.typecheck = libs + run("typecheck");
    else if (existsSync(resolve(work, "tsconfig.json")) && "typescript" in { ...(pkg as { dependencies?: object; devDependencies?: object }).dependencies, ...(pkg as { devDependencies?: object }).devDependencies }) out.typecheck = "npx --no-install tsc --noEmit";
    if (s.lint) out.lint = libs + run("lint");
    if (s.build) out.build = run("build");
  } catch { /* no package.json: nothing to detect */ }
  const t = task.checks ?? {};
  for (const k of ["install", "typecheck", "lint", "build"] as const) if (t[k] !== undefined) { if (t[k]) out[k] = t[k]; else delete out[k]; }
  const run = t.run ?? task.ui;
  if (run) out.run = { command: run.command, url: run.url };
  return out;
}

// Start the app, wait until the URL answers (up to 60 s), then stop it. Command and URL travel as environment variables, never spliced into the script.
const RUN_SCRIPT = `sh -c "$CHECK_CMD" > /tmp/app.log 2>&1 & pid=$!; ok=; i=0
while [ $i -lt 60 ]; do
  if curl -s -o /dev/null -m 2 -w '%{http_code}' "$CHECK_URL" | grep -qE '^[23]'; then ok=1; break; fi
  kill -0 $pid 2>/dev/null || break
  i=$((i+1)); sleep 1
done
kill $pid 2>/dev/null
[ -n "$ok" ] || { echo "the app did not answer at $CHECK_URL"; tail -n 30 /tmp/app.log; exit 1; }
echo "app answered at $CHECK_URL"`;

const timeout = () => Number(process.env.FACTORY_CHECK_TIMEOUT_MS) || 300_000;
const tail = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-1500);

export function runCheck(dir: string, name: CheckName, cfg: ChecksConfig): CheckResult | undefined {
  const cmd = name === "run" ? cfg.run?.command : cfg[name];
  if (!cmd) return undefined;
  const t0 = Date.now();
  const r = name === "run"
    ? dockerRun({ dir, entrypoint: "sh", args: ["-c", RUN_SCRIPT], env: { CHECK_CMD: cmd, CHECK_URL: cfg.run!.url }, timeoutMs: timeout(), label: "check run (start the app)" })
    : dockerRun({ dir, entrypoint: "sh", args: ["-c", cmd], timeoutMs: timeout(), label: `check ${name}` });
  return { name, command: cmd, ok: r.code === 0, seconds: Math.round((Date.now() - t0) / 100) / 10, output: tail(r.stdout + r.stderr) };
}
export const runChecks = (dir: string, cfg: ChecksConfig, names: CheckName[]): CheckResult[] =>
  names.map((n) => runCheck(dir, n, cfg)).filter((r): r is CheckResult => !!r);

// Dependency install: the only check with network, through the egress proxy (the registry host must be in egress.json).
// A private registry: the project's own .npmrc says which hosts its packages come from; FACTORY_NPM_TOKEN (a name only, from your environment) is
// the token for them. The container writes its own ~/.npmrc that refers to ${FACTORY_NPM_TOKEN} (npm, pnpm and yarn expand it), so the token is in no
// file of the project, no command line and no log, and it exists only in the install container. Agent containers never get it.
export function registryHosts(dir: string): string[] {
  let t = "";
  try { t = readFileSync(resolve(dir, ".npmrc"), "utf8"); } catch { return []; }
  const hosts = new Set<string>();
  for (const m of t.matchAll(/^\s*(?:@[\w.-]+:)?registry\s*=\s*"?https:\/\/([a-z0-9.-]+(?::\d+)?)(\/[^\s"]*)?"?\s*$/gim)) hosts.add(m[1] + (m[2] ?? "/"));
  return [...hosts];
}
export function installScript(dir: string, cmd: string, token = !!process.env.FACTORY_NPM_TOKEN): string {
  const regs = token ? registryHosts(dir) : [];
  const lines = regs.map((h) => `//${h.endsWith("/") ? h : h + "/"}:_authToken=\${FACTORY_NPM_TOKEN}`);
  const inner = regs.length ? `printf '%s\\n' ${lines.map((l) => "'" + l + "'").join(" ")} >> "$HOME/.npmrc" && ${cmd}` : cmd;
  // Dependencies sit in volumes keyed by the lockfile: when the marker is there, the same lockfile was installed before and nothing is downloaded or linked.
  return existsSync(resolve(dir, ".factory", "deps.json")) ? `if [ -f node_modules/.factory-ok ]; then echo "dependencies reused (same lockfile as an earlier run)"; else ${inner} && touch node_modules/.factory-ok; fi` : inner;
}
export function runInstall(dir: string, cmd: string): { ok: boolean; output: string } {
  const r = dockerRun({ dir, entrypoint: "sh", args: ["-c", installScript(dir, cmd)], network: "proxy", timeoutMs: 600_000, cache: "rw", label: "install dependencies", secretEnv: ["FACTORY_NPM_TOKEN"] });
  return { ok: r.code === 0, output: tail(r.stdout + r.stderr) };
}

// Checks run AFTER the changes. Only a check that fails then is run on the untouched original, to tell "already broken" from "broken by this run": a
// healthy project never pays for an upfront baseline. The original is copied once, on demand (no .git, node_modules or harness); its dependencies come from
// the same Docker volumes, because the lockfile is the same.
export function originalCopy(src: string, runDir: string): string {
  const dest = resolve(runDir, "orig");
  if (!existsSync(dest)) {
    cpSync(src, dest, { recursive: true, filter: (p) => !/(^|[\\/])(\.git|node_modules|\.factory|\.opencode)([\\/]|$)/.test(p.slice(src.length)) });
    writeDeps(dest); writePrep(dest);
  }
  return dest;
}
// Adds to `base` the original's result for every check that just failed and has none yet. Returns true when it added something (so it can be saved).
export function fillBaseline(base: CheckResult[], now: CheckResult[], cfg: ChecksConfig, orig: () => string): boolean {
  let added = false;
  for (const n of now) if (!n.ok && !base.some((b) => b.name === n.name)) { const r = runCheck(orig(), n.name, cfg); if (r) { base.push(r); added = true; } }
  return added;
}

// A check that passed at the start must still pass. One that was already failing is reported, not blamed on this run, unless `strict`
// (a new project has no earlier state to excuse it).
export function checkGate(base: CheckResult[], now: CheckResult[], strict = false): { failed: CheckResult[]; preexisting: CheckResult[] } {
  const failed: CheckResult[] = [], preexisting: CheckResult[] = [];
  for (const n of now) {
    if (n.ok) continue;
    const b = base.find((x) => x.name === n.name);
    (strict || !b || b.ok ? failed : preexisting).push(n);
  }
  return { failed, preexisting };
}
export const describeFailed = (f: CheckResult[]): string => f.map((x) => `${x.name} failed (\`${x.command}\`):\n${x.output}`).join("\n\n");
