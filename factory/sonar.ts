import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

// SonarQube Community Build: one branch only, no PR analysis. So each run scans the workdir under its own
// project key before and after the change, and the gate compares the two issue sets.
const BASE = process.env.SONAR_URL ?? "http://127.0.0.1:9000";
const CFG = ".factory/sonar.json"; // gitignored; holds the admin password and an API token

export interface Cfg { password: string; token: string }

export function loadCfg(): Cfg | undefined {
  return existsSync(CFG) ? (JSON.parse(readFileSync(CFG, "utf8")) as Cfg) : undefined;
}

const basic = (user: string, pass = "") => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");

// FACTORY_SONAR=off skips the Sonar gate everywhere (results say `sonar: skipped`): for fast local and test runs.
export async function sonarUp(): Promise<boolean> {
  if (process.env.FACTORY_SONAR === "off") return false;
  try {
    const r = await fetch(`${BASE}/api/system/status`, { signal: AbortSignal.timeout(5000) });
    return ((await r.json()) as { status: string }).status === "UP";
  } catch {
    return false;
  }
}

// One-time: replace the default admin password and mint an API token. Idempotent once the cfg file exists.
export async function setup(): Promise<Cfg> {
  const existing = loadCfg();
  if (existing) return existing;
  const password = randomBytes(12).toString("base64url") + "Aa1!";
  const ch = await fetch(`${BASE}/api/users/change_password`, {
    method: "POST",
    headers: { authorization: basic("admin", "admin"), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ login: "admin", previousPassword: "admin", password }),
  });
  if (!ch.ok) throw new Error(`sonar setup: default admin password already changed (HTTP ${ch.status}); put password+token in ${CFG}`);
  const tk = await fetch(`${BASE}/api/user_tokens/generate`, {
    method: "POST",
    headers: { authorization: basic("admin", password), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name: `factory-${Date.now()}` }),
  });
  if (!tk.ok) throw new Error(`sonar setup: token generation failed (HTTP ${tk.status})`);
  const cfg: Cfg = { password, token: ((await tk.json()) as { token: string }).token };
  mkdirSync(resolve(".factory"), { recursive: true });
  writeFileSync(CFG, JSON.stringify(cfg, null, 2));
  return cfg;
}

// Scanner runs in its own container on the factory network (not the agent sandbox). Token passed by env name only.
export function scan(workDir: string, projectKey: string, cfg: Cfg): { ok: boolean; log: string } {
  const r = spawnSync(
    "docker",
    [
      "run", "--rm", "--network", "factory",
      "-e", "SONAR_TOKEN", "-e", "SONAR_HOST_URL=http://sonarqube:9000",
      "-v", `${resolve(workDir)}:/usr/src:ro`,
      "sonarsource/sonar-scanner-cli:latest",
      `-Dsonar.projectKey=${projectKey}`, "-Dsonar.sources=src",
      ...(existsSync(resolve(workDir, "test")) ? ["-Dsonar.tests=test"] : []),
      "-Dsonar.scm.disabled=true", "-Dsonar.working.directory=/tmp/sw", "-Dsonar.qualitygate.wait=true",
    ],
    { encoding: "utf8", env: { ...process.env, SONAR_TOKEN: cfg.token }, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 },
  );
  // a failed quality gate exits non-zero but the analysis still exists; only a missing analysis is a real failure
  const log = (r.stdout ?? "") + (r.stderr ?? "");
  const analysed = /ANALYSIS SUCCESSFUL|QUALITY GATE STATUS: (PASSED|FAILED)/.test(log);
  return { ok: r.status === 0 || analysed, log: log.slice(-1500) };
}

// Pooled connections to Sonar occasionally arrive closed; retry a few times before giving up.
async function fetchRetry(url: string, init: RequestInit, tries = 4): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw new Error(`sonar unreachable after ${tries} tries: ${String((last as Error)?.message)}`);
}

// Open issues for the project: stable key + rule + file:line, so the diff can name what is new.
export async function issues(projectKey: string, cfg: Cfg): Promise<{ key: string; rule: string; where: string; message: string }[]> {
  const out: { key: string; rule: string; where: string; message: string }[] = [];
  for (let p = 1; p <= 10; p++) {
    const r = await fetchRetry(`${BASE}/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=500&p=${p}`, {
      headers: { authorization: basic(cfg.token) },
    });
    if (!r.ok) throw new Error(`sonar issues: HTTP ${r.status}`);
    const j = (await r.json()) as { issues: { key: string; rule: string; component: string; line?: number; message: string }[]; paging: { total: number } };
    out.push(...j.issues.map((i) => ({ key: i.key, rule: i.rule, where: `${i.component.split(":").pop()}:${i.line ?? 0}`, message: i.message })));
    if (out.length >= j.paging.total) break;
  }
  return out;
}

export async function analyze(workDir: string, projectKey: string, cfg: Cfg) {
  const s = scan(workDir, projectKey, cfg);
  if (!s.ok) throw new Error(`sonar scan failed: ${s.log.slice(-400)}`);
  return issues(projectKey, cfg);
}
