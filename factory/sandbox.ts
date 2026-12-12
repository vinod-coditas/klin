import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { providerKeyNames } from "./models.ts";

export const IMAGE = "factory-agent:dev";
// Host env vars passed by NAME only, so values never appear on a command line. Add the event-day provider key here.
const PASSTHROUGH_ENV = ["OPENROUTER_API_KEY", "OPENAI_API_KEY"];

export interface RunResult { code: number; stdout: string; stderr: string }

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

export function dockerRun(opts: {
  dir: string; args: string[]; entrypoint?: string; timeoutMs?: number; env?: Record<string, string>; network?: "proxy" | "none";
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
  const args = [
    "run", "--rm", "--label", `factory.workdir=${resolve(opts.dir)}`,
    "-v", `${resolve(opts.dir)}:/work`, "-v", `${PKG_CACHE}:/cache${opts.cache ? "" : ":ro"}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "2g", "--pids-limit", "256",
    "--network", network === "proxy" ? NET : "none",
    ...env,
    ...(opts.entrypoint ? ["--entrypoint", opts.entrypoint] : []),
    IMAGE, ...opts.args,
  ];
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: opts.timeoutMs ?? 300_000, maxBuffer: 64 * 1024 * 1024 });
  if (interrupted(opts.dir)) throw new ChangeRequested(); // the container was killed by `amend --now`: its output is not trustworthy
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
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
