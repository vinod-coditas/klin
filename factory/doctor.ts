import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runAgent } from "./agent.ts";
import { loadModels, validate } from "./models.ts";
import { IMAGE } from "./sandbox.ts";

export type Check = { name: string; ok: boolean; detail: string; warn?: boolean };

// shell:true so Windows .cmd/.ps1 shims (npm global bins) resolve
const run = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: "utf8", shell: true, timeout: 20000 }).trim();

function check(name: string, fn: () => string, warnOnly = false): Check {
  try { return { name, ok: true, detail: fn().split("\n")[0] }; }
  catch (e) { return { name, ok: warnOnly, warn: warnOnly, detail: String((e as Error).message).split("\n")[0] }; }
}

// Hosts the egress proxy refused (from its JSON log). On event day this names the provider host to add to egress.json.
export function deniedHosts(log: string): string[] {
  const hosts = new Set<string>();
  for (const line of log.split("\n")) {
    try { const e = JSON.parse(line); if (e.decision === "deny" && typeof e.host === "string") hosts.add(e.host); } catch { /* not a log line */ }
  }
  return [...hosts];
}

// One tiny call through the real sandbox path (container, proxy, provider). Costs a few tokens.
export function modelCheck(model: string, proxyLog: () => string = () => spawnSync("docker", ["logs", "--since", "3m", "factory-egress"], { encoding: "utf8" }).stdout ?? ""): Check {
  const dir = resolve(".factory/doctor");
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const r = runAgent({ dir, phase: "classify", model, prompt: "Reply with the single word: ok", timeoutMs: 120_000 });
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  if (!r.providerError && r.text.trim()) return { name: `model ${model}`, ok: true, detail: `replied in ${secs}s` };
  if (r.providerError) return { name: `model ${model}`, ok: false, detail: r.providerError };
  const denied = deniedHosts(proxyLog());
  return {
    name: `model ${model}`, ok: false,
    detail: `no reply (exit ${r.code}). ${denied.length ? `The egress proxy refused: ${denied.join(", ")}. Add the provider host to egress.json.` : "Check the API key env var, the model id and egress.json."}`,
  };
}

export function doctor(opts: { models: boolean }): Check[] {
  const checks: Check[] = [
    check("node", () => run("node", ["--version"])),
    check("docker", () => run("docker", ["--version"])),
    check("docker daemon", () => run("docker", ["info", "--format", "{{.ServerVersion}}"])),
    check("opencode", () => run("opencode", ["--version"])),
    check("git", () => run("git", ["--version"])),
    check("sandbox image", () => (run("docker", ["image", "inspect", IMAGE, "--format", "{{.Id}}"]), `${IMAGE} present`)),
    check("browser tests (playwright + chromium in image)", () => run("docker", ["run", "--rm", "--entrypoint", "playwright", IMAGE, "--version"])),
  ];
  let tiers: string[] = [];
  try {
    const m = loadModels();
    const v = validate(m);
    tiers = [...new Set(Object.values(m.tiers))];
    checks.push({ name: "models.json", ok: !v.errors.length, detail: v.errors.length ? v.errors.join("; ") : `${tiers.length} distinct model(s)` });
    for (const [id, p] of Object.entries(m.providers ?? {})) { // the key is never printed, only whether it is set
      checks.push({ name: `provider ${id}`, ok: !!process.env[p.apiKeyEnv], detail: process.env[p.apiKeyEnv] ? `${p.baseURL}, key in ${p.apiKeyEnv} (set)` : `environment variable ${p.apiKeyEnv} is not set (PowerShell: $env:${p.apiKeyEnv} = "sk-or-...")` });
    }
    for (const w of v.warnings) checks.push({ name: "models.json", ok: true, warn: true, detail: w });
  } catch (e) { checks.push({ name: "models.json", ok: false, detail: (e as Error).message }); }
  checks.push(check("egress.json", () => { const a = JSON.parse(readFileSync("egress.json", "utf8").replace(/^﻿/, "")).allow; if (!Array.isArray(a) || !a.length) throw new Error("allow list is empty: agents cannot reach any model"); return `agents may reach: ${a.join(", ")}`; }));
  checks.push({ name: "extra egress hosts", ok: true, warn: !process.env.FACTORY_EGRESS_ALLOW || /(^|[\s,])\*($|[\s,])/.test(process.env.FACTORY_EGRESS_ALLOW), detail: /(^|[\s,])\*($|[\s,])/.test(process.env.FACTORY_EGRESS_ALLOW ?? "") ? "FACTORY_EGRESS_ALLOW=* : agents and installs can reach ANY HTTPS host (every connection is still logged). Unset it to go back to the allowlist." : process.env.FACTORY_EGRESS_ALLOW ? `FACTORY_EGRESS_ALLOW adds: ${process.env.FACTORY_EGRESS_ALLOW}` : "none (FACTORY_EGRESS_ALLOW is not set; set it if agents must reach a docs or registry host that is not in egress.json)" });
  checks.push({ name: "private registry token", ok: true, warn: !process.env.FACTORY_NPM_TOKEN, detail: process.env.FACTORY_NPM_TOKEN ? "FACTORY_NPM_TOKEN is set (used only for hosts in the project's .npmrc, only in the install step)" : "FACTORY_NPM_TOKEN is not set (only needed when a project installs from a private registry)" });
  checks.push(check("sonarqube", () => { const o = run("curl", ["-s", "-m", "5", "http://127.0.0.1:9000/api/system/status"]); if (!o.includes('"UP"')) throw new Error("not UP (quality gate will be skipped and reported as skipped)"); return "UP"; }, true));
  if (opts.models) for (const m of tiers) checks.push(modelCheck(m));
  else checks.push({ name: "models reachable", ok: true, warn: true, detail: "not checked; run `npm run doctor -- --models` (costs a few tokens per model)" });
  return checks;
}

export function runDoctor(models: boolean): number {
  const checks = doctor({ models });
  for (const c of checks) console.log(`${c.warn ? "warn" : c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
  return checks.every((c) => c.ok) ? 0 : 1;
}
