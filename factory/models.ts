import { readFileSync } from "node:fs";

// A model host that is not built into OpenCode: any OpenAI-compatible endpoint. The key is NEVER stored here, only the NAME of the environment
// variable that holds it; it travels into the container by name and OpenCode reads it with {env:NAME}.
export interface Provider { name?: string; baseURL: string; apiKeyEnv: string; models: Record<string, { name?: string; context?: number; output?: number }> }
export interface Models {
  providers?: Record<string, Provider>;
  tiers: Record<string, string>;
  agents: Record<string, string>;
  limits: { maxRetries: number; maxCycles: number; stepsPerAgent: number; maxTokensPerRun: number; agentTimeoutSec?: number; shortStepTimeoutSec?: number };
}

// Strip a UTF-8 BOM: Windows editors and PowerShell add one and JSON.parse rejects it.
let active: Models | undefined; // the models file the current run loaded: agent containers get its providers and timeout
export const loadModels = (path = "models.json"): Models => (active = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")));
export const activeProviders = (): Record<string, Provider> => active?.providers ?? {};
// Steps that only read code and write a short document: a model that has not answered in a few minutes is stuck or queued, not thinking. They get a short limit
// (and a retry, see runAgent); coding steps keep the long one.
const SHORT_PHASES = new Set(["spec", "architecture", "plan", "chore-plan", "change-plan", "app-probe", "hypothesize"]);
export const stepTimeoutMs = (phase: string): number => {
  const long = activeTimeoutMs(), short = (active?.limits.shortStepTimeoutSec ?? 300) * 1000;
  return SHORT_PHASES.has(phase) ? Math.min(short, long) : long;
};
export const activeTimeoutMs = (): number => (active?.limits.agentTimeoutSec ?? 1200) * 1000; // slow shared GPUs: ~12 tokens/s needs minutes per step
export const providerKeyNames = (): string[] => Object.values(activeProviders()).map((p) => p.apiKeyEnv);

// Provider keys that are not set in this shell. Checked before any work starts, so a missing key stops the run at once instead of after a clone.
export function missingKeys(): { provider: string; env: string; baseURL: string }[] {
  loadModels();
  return Object.entries(activeProviders()).filter(([, p]) => !process.env[p.apiKeyEnv]?.trim()).map(([provider, p]) => ({ provider, env: p.apiKeyEnv, baseURL: p.baseURL }));
}
export function missingKeysMessage(m: { provider: string; env: string; baseURL: string }[]): string {
  return m.map((k) => `The model key is not set: ${k.env} (provider ${k.provider}, ${k.baseURL}).`).join("\n") +
    `\n  PowerShell:  $env:${m[0].env} = "sk-or-..."\n  cmd.exe:     set ${m[0].env}=sk-or-...   (no quotes)\n` +
    "Set it in the SAME window you run factory from: a variable set in another window, or in PowerShell while you are in cmd, does not carry over.";
}

// Inline OpenCode config (OPENCODE_CONFIG_CONTENT) declaring the custom providers. Holds no secret: apiKey is the literal text {env:NAME}.
export function opencodeConfig(providers: Record<string, Provider> = activeProviders()): string | undefined {
  const names = Object.keys(providers);
  if (!names.length) return undefined;
  const provider: Record<string, unknown> = {};
  for (const [id, p] of Object.entries(providers)) {
    provider[id] = {
      npm: "@ai-sdk/openai-compatible", name: p.name ?? id,
      options: { baseURL: p.baseURL, apiKey: `{env:${p.apiKeyEnv}}` },
      models: Object.fromEntries(Object.entries(p.models).map(([m, v]) => [m, { name: v.name ?? m, tool_call: true, limit: { context: v.context ?? 131072, output: v.output ?? 8192 } }])),
    };
  }
  // OpenCode picks a built-in "small model" for side jobs such as naming a session, and for an OpenRouter provider that default is a model of its own choosing, not one of ours.
  // Pin it to the cheap tier so every call a run makes goes to a model listed in models.json.
  const small = active?.tiers.cheap;
  return JSON.stringify({ $schema: "https://opencode.ai/config.json", provider, ...(small && small.split("/")[0] in providers ? { small_model: small } : {}) });
}

export function modelFor(m: Models, agent: string): string {
  const tier = m.agents[agent];
  if (!tier) throw new Error(`unknown agent: ${agent}`);
  const model = m.tiers[tier];
  if (!model) throw new Error(`agent ${agent} uses undefined tier: ${tier}`);
  return model;
}

// Errors are blocking; warnings are advisory (e.g. reviewer shares a model with the coder).
export function validate(m: Models): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [t, model] of Object.entries(m.tiers)) {
    if (!/^[^/\s]+\/\S+$/.test(model)) errors.push(`tier ${t}: "${model}" is not provider/model`);
  }
  for (const [id, p] of Object.entries(m.providers ?? {})) {
    if (!/^[a-z][\w-]*$/.test(id)) errors.push(`provider "${id}": use a plain lowercase id`);
    if (!/^https:\/\/[^\s@]+$/.test(p.baseURL ?? "")) errors.push(`provider ${id}: baseURL must be https:// with no credentials in it`);
    if (!/^[A-Z][A-Z0-9_]*$/.test(p.apiKeyEnv ?? "")) errors.push(`provider ${id}: apiKeyEnv must be the NAME of an environment variable (like OPENROUTER_API_KEY), never the key`);
    if (!p.models || !Object.keys(p.models).length) errors.push(`provider ${id}: list at least one model`);
  }
  for (const [t, model] of Object.entries(m.tiers)) {
    const [prov, ...rest] = model.split("/");
    const p = m.providers?.[prov];
    if (p && !(rest.join("/") in p.models)) errors.push(`tier ${t}: ${model} is not listed under provider ${prov}`);
  }
  for (const [a, tier] of Object.entries(m.agents)) {
    if (!(tier in m.tiers)) errors.push(`agent ${a}: undefined tier ${tier}`);
  }
  if (errors.length === 0 && modelFor(m, "reviewer") === modelFor(m, "coder")) {
    warnings.push("reviewer and coder use the same model; independent review is weaker");
  }
  return { errors, warnings };
}
