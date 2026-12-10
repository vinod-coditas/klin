import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

export const IMAGE = "factory-agent:dev";
// Host env vars passed by NAME only, so values never appear on a command line. Add the event-day provider key here.
const PASSTHROUGH_ENV = ["OPENROUTER_API_KEY", "OPENAI_API_KEY"];

export interface RunResult { code: number; stdout: string; stderr: string }

// Hardened one-shot container: only `dir` is mounted, no caps, no privilege escalation, bounded memory/pids.
// ponytail: network is open (Docker cannot filter by domain); add an allowlist proxy on an internal network.
export function dockerRun(opts: {
  dir: string; args: string[]; entrypoint?: string; timeoutMs?: number; env?: Record<string, string>;
}): RunResult {
  const env = [
    ...PASSTHROUGH_ENV.filter((n) => process.env[n]).flatMap((n) => ["-e", n]),
    ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]), // non-secret values only
  ];
  const args = [
    "run", "--rm",
    "-v", `${resolve(opts.dir)}:/work`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "2g", "--pids-limit", "256",
    ...env,
    ...(opts.entrypoint ? ["--entrypoint", opts.entrypoint] : []),
    IMAGE, ...opts.args,
  ];
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: opts.timeoutMs ?? 300_000, maxBuffer: 64 * 1024 * 1024 });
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
