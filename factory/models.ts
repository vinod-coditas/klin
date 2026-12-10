import { readFileSync } from "node:fs";

export interface Models {
  tiers: Record<string, string>;
  agents: Record<string, string>;
  limits: { maxRetries: number; maxCycles: number; stepsPerAgent: number; maxTokensPerRun: number };
}

// Strip a UTF-8 BOM: Windows editors and PowerShell add one and JSON.parse rejects it.
export const loadModels = (path = "models.json"): Models => JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));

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
  for (const [a, tier] of Object.entries(m.agents)) {
    if (!(tier in m.tiers)) errors.push(`agent ${a}: undefined tier ${tier}`);
  }
  if (errors.length === 0 && modelFor(m, "reviewer") === modelFor(m, "coder")) {
    warnings.push("reviewer and coder use the same model; independent review is weaker");
  }
  return { errors, warnings };
}
