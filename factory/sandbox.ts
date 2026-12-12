import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { providerKeyNames } from "./models.ts";

export const IMAGE = "factory-agent:dev";
// Host env vars passed by NAME only, so values never appear on a command line. Add the event-day provider key here.
const PASSTHROUGH_ENV = ["OPENROUTER_API_KEY", "OPENAI_API_KEY"];

export interface RunResult { code: number; stdout: string; stderr: string; timedOut?: boolean }

export const PKG_CACHE = "factory-pkg-cache";
const NET = "factory-agent-net"; // --internal: no route to the outside
const PROXY = "factory-egress";
const PROXY_URL = `http://${PROXY}:3128`;
const docker = (args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
let egressReady = false;

// Starts (or restarts when egress.json changed) the allowlist proxy and the internal network. Fail closed: throws if it cannot.
export function ensureEgress(): void {
  if (egressReady) return;
  const allow = readFileSync(resolve("egress.json"));
  const extra = process.env.FACTORY_EGRESS_ALLOW ?? "";
  const hash = createHash("sha1").update(allow).update(extra).update(readFileSync(resolve("factory/egress.ts"))).digest("hex").slice(0, 12); // restart on a new allowlist OR new proxy code
  if (docker(["network", "inspect", NET]).status !== 0) {
    const n = docker(["network", "create", "--internal", NET]);
    if (n.status !== 0) throw new Error(`egress: cannot create network: ${n.stderr.trim()}`);
  }
  const cur = docker(["inspect", "-f", "{{.State.Running}} {{index .Config.Labels \"factory.allow\"}}", PROXY]);
  if (cur.status !== 0 || cur.stdout.trim() !== `true ${hash}`) {
    docker(["rm", "-f", PROXY]);
    const r = docker([
      "run", "-d", "--name", PROXY, "--label", `factory.allow=${hash}`,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "256m", "--pids-limit", "128", "-e", `FACTORY_EGRESS_ALLOW=${extra}`, // host names only, never a secret
      "-v", `${resolve("factory/egress.ts")}:/srv/egress.ts:ro`, "-v", `${resolve("egress.json")}:/srv/egress.json:ro`,
      "--entrypoint", "node", IMAGE, "--experimental-strip-types", "/srv/egress.ts", "3128", "/srv/egress.json",
    ]); // starts on the default bridge (has internet); then also joins the internal network
    if (r.status !== 0) throw new Error(`egress: cannot start proxy: ${r.stderr.trim()}`);
    const c = docker(["network", "connect", NET, PROXY]);
    if (c.status !== 0) throw new Error(`egress: cannot attach proxy to ${NET}: ${c.stderr.trim()}`);
    for (let i = 0; i < 40; i++) { // wait for readiness
      if (docker(["logs", PROXY]).stdout.includes('"listening"')) break;
      spawnSync("node", ["-e", "setTimeout(()=>{},250)"]);
    }
  }
  egressReady = true;
}

// Hardened one-shot container: only `dir` is mounted, no caps, no privilege escalation, bounded memory/pids.
// network "proxy": internal network + allowlist proxy (agents that call a model). "none": no network at all (test runs).
// Thrown when `factory amend --now` asked the run to stop what it is doing (see inbox.ts). The orchestrator rolls the step back and resumes.
export class ChangeRequested extends Error { constructor() { super("a change request (--now) interrupted the running step"); } }
const interrupted = (dir: string): boolean => existsSync(resolve(dir, "..", "inbox", "NOW")); // a run's work dir sits next to its inbox/

// Progress on stderr (stdout is the result): a line when a container starts and ends, and a "still running" line every FACTORY_HEARTBEAT_SEC (30) seconds.
// The orchestrator blocks while a container runs, so the heartbeat is a tiny helper process that prints on its own. FACTORY_QUIET=1 silences it.
export const progress = (msg: string): void => { if (!quiet()) console.error(msg); };
const quiet = (): boolean => !!process.env.FACTORY_QUIET || !!process.env.NODE_TEST_CONTEXT;
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "run";
const HEARTBEAT = `const [label, name, every, ppid] = process.argv.slice(1), t0 = Date.now();
setInterval(() => { try { process.kill(Number(ppid), 0); } catch { process.exit(0); }
  const s = Math.round((Date.now() - t0) / 1000);
  console.error("  ... " + label + " still running (" + Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0") + "s); live output: docker logs -f " + name); }, Number(every) * 1000);`;
const startHeartbeat = (label: string, name: string): (() => void) => {
  if (quiet()) return () => {};
  const p = spawn(process.execPath, ["-e", HEARTBEAT, label, name, String(Number(process.env.FACTORY_HEARTBEAT_SEC) || 30), String(process.pid)], { stdio: ["ignore", "ignore", "inherit"] });
  p.unref();
  return () => { try { p.kill(); } catch { /* already gone */ } };
};

// Dependencies live in Docker volumes, not in the project folder (see depsKey in workspace.ts): .factory/deps.json names them, and every container of the run
// mounts them over the project's node_modules folders. A new volume is root-owned, so it is created and handed to the sandbox user once.
const ensured = new Set<string>();
function depsMounts(dir: string): string[] {
  let j: { key?: string; dirs?: unknown };
  try { j = JSON.parse(readFileSync(resolve(dir, ".factory", "deps.json"), "utf8")); } catch { return []; }
  if (!j.key || !/^[a-f0-9]{12}$/.test(j.key) || !Array.isArray(j.dirs)) return [];
  const vols = (j.dirs as unknown[]).filter((d): d is string => typeof d === "string" && /^[\w./@-]+$/.test(d) && !d.includes("..") && !d.startsWith("/"))
    .map((d) => ({ name: `factory-deps-${j.key}-${d === "." ? "root" : d.replace(/[^a-z0-9]+/gi, "-")}`, path: `/work/${d === "." ? "" : d + "/"}node_modules` }));
  const fresh = vols.filter((v) => !ensured.has(v.name) && docker(["volume", "inspect", v.name]).status !== 0);
  if (fresh.length) {
    for (const v of fresh) docker(["volume", "create", v.name]);
    const r = docker(["run", "--rm", "--user", "0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--entrypoint", "chown", ...fresh.flatMap((v, i) => ["-v", `${v.name}:/v${i}`]), IMAGE, "10001:10001", ...fresh.map((_, i) => `/v${i}`)]);
    if (r.status !== 0) throw new Error(`cannot prepare the dependency volumes: ${r.stderr.trim()}`);
  }
  vols.forEach((v) => ensured.add(v.name));
  return vols.flatMap((v) => ["-v", `${v.name}:${v.path}`]);
}

export function dockerRun(opts: {
  dir: string; args: string[]; entrypoint?: string; timeoutMs?: number; env?: Record<string, string>; network?: "proxy" | "none";
  label?: string; // what this container is doing, in words: shown in progress lines and used for the container name (docker ps)
  cache?: "rw"; // the install step may fill the shared package cache; every other run only reads it
  secretEnv?: string[]; // names of environment variables to pass through by NAME for this one run (a secret never goes on a command line)
}): RunResult {
  if (interrupted(opts.dir)) throw new ChangeRequested();
  const network = opts.network ?? "none"; // default deny: a caller must ask for network access
  if (network === "proxy") ensureEgress();
  const proxyEnv = network === "proxy"
    ? { HTTPS_PROXY: PROXY_URL, HTTP_PROXY: PROXY_URL, https_proxy: PROXY_URL, http_proxy: PROXY_URL, NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1", NODE_USE_ENV_PROXY: "1" } // NODE_USE_ENV_PROXY: Node's own fetch (corepack downloading a pinned pnpm) honours the proxy variables
    : {};
  // Shared package cache (a Docker volume that outlives runs). Read-only except for install, so a test run or an agent cannot alter what later installs reuse.
  const cacheEnv: Record<string, string> = opts.cache ? { COREPACK_HOME: "/cache/corepack", npm_config_cache: "/cache/npm", npm_config_store_dir: "/cache/pnpm-store", XDG_CACHE_HOME: "/cache/xdg", YARN_CACHE_FOLDER: "/cache/yarn", npm_config_prefer_offline: "true" } : { COREPACK_HOME: "/cache/corepack" };
  const env = [
    ...[...PASSTHROUGH_ENV, ...providerKeyNames(), ...(opts.secretEnv ?? [])].filter((n) => process.env[n]).flatMap((n) => ["-e", n]), // names only: the value never touches a command line
    ...Object.entries({ ...cacheEnv, ...opts.env, ...proxyEnv }).flatMap(([k, v]) => ["-e", `${k}=${v}`]), // non-secret values only
  ];
  const label = opts.label ?? (opts.entrypoint ? `${opts.entrypoint} command` : "agent step");
  const name = `factory-${slug(label)}-${Math.random().toString(36).slice(2, 6)}`;
  const args = [
    "run", "--rm", "--name", name, "--label", `factory.workdir=${resolve(opts.dir)}`, "--label", `factory.step=${label}`,
    "-v", `${resolve(opts.dir)}:/work`, ...depsMounts(opts.dir), "-v", `${PKG_CACHE}:/cache${opts.cache ? "" : ":ro"}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "2g", "--pids-limit", "256",
    "--network", network === "proxy" ? NET : "none",
    ...env,
    ...(opts.entrypoint ? ["--entrypoint", opts.entrypoint] : []),
    IMAGE, ...opts.args,
  ];
  const t0 = Date.now();
  if (!quiet()) console.error(`> ${label}  (container ${name})`);
  const stop = startHeartbeat(label, name);
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: opts.timeoutMs ?? 300_000, maxBuffer: 64 * 1024 * 1024 });
  stop();
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (timedOut) docker(["rm", "-f", name]); // killing the docker client does not stop the container
  if (!quiet()) { const s = Math.round((Date.now() - t0) / 100) / 10; console.error(timedOut ? `x ${label} timed out after ${s}s (container removed)` : (r.status ?? 1) === 0 ? `ok ${label} (${s}s)` : `x ${label} failed, exit ${r.status ?? 1} (${s}s)`); }
  if (interrupted(opts.dir)) throw new ChangeRequested(); // the container was killed by `amend --now`: its output is not trustworthy
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut };
}

// Fresh isolated copy of a source dir for one run.
// ponytail: copy, not `git worktree`; switch to worktrees for real repos so the PR branch is tracked.
export function prepareWorkdir(src: string, runDir: string): string {
  const work = resolve(runDir, "work");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  cpSync(src, work, { recursive: true });
  // Inject the OpenCode adapter (guard plugin + its pure decision module) and the scratch dir for run artifacts.
  const plug = resolve(work, ".opencode", "plugins", "factory-guard");
  cpSync(resolve("adapters/opencode/plugins/factory-guard"), plug, { recursive: true });
  cpSync(resolve("factory/guard.ts"), resolve(plug, "guard.ts"));
  mkdirSync(resolve(work, ".factory"), { recursive: true });
  return work;
}
