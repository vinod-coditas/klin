import type { ChecksConfig } from "./checks.ts";
// Task router: rules first. Unclear -> needsHuman (an LLM fallback can be added later behind the same shape).
export type TaskType = "fix" | "feature" | "new-project" | "chore";
export type Size = "S" | "M" | "L";
export interface Task { title: string; body?: string; labels?: string[]; ui?: { command: string; url: string }; checks?: ChecksConfig; source?: { text: string; repo?: string } } // ui: how to start the app for browser tests
export interface Route {
  type: TaskType | "unknown";
  size: Size;
  confidence: number; // 0..1, margin between best and second-best score
  needsHuman: boolean;
  approvals: string[];
  reasons: string[];
}

const PATTERNS: Record<TaskType, { re: RegExp; weight: number }> = {
  fix: {
    re: /\b(fix(es|ed)?|bugs?|crash(es|ed)?|errors?|exceptions?|regressions?|broken|fail(s|ed|ing|ure)?|not (working|applied|updated|shown|saved|sent|found|respected)|(does|do|did|is|are)(n't| not)|never|ignored|missing|instead of|wrongly|unexpected(ly)?|off[- ]by[- ]one|incorrect|wrong|stack ?trace|throws?|thrown|nan|undefined|skips?|drops?|dropped|duplicat\w+|leaks?|race condition|deadlock|hangs?|freez\w+|time ?outs?|corrupt\w*|twice|steps( to reproduce)?:|repro(duce|duction)?)\b/gi,
    weight: 1,
  },
  chore: {
    re: /\b(refactor(ing)?|rename|clean ?up|bump|upgrade|dependenc(y|ies)|documentation|readme|lint|typos?)\b/gi,
    weight: 1,
  },
  "new-project": {
    re: /\b(new (project|service|app|application|module|repo)|from scratch|greenfield|bootstrap|scaffold)\b/gi,
    weight: 2,
  },
  feature: {
    re: /\b(add|implement|support|introduce|enable|create|build|feature|endpoint|allow(s|ing)?|able to|upload|webhooks?|rate limit\w*)\b/gi,
    weight: 1,
  },
};
const FIELD_WEIGHT = { label: 3, title: 2, body: 1 };
const RISK = /\b(auth\w*|payments?|billing|security|migrations?|schema|database|permissions?|encrypt\w*|multi-?tenant|breaking)\b/gi;
const BROAD = /\b(across|multiple|all|every|entire)\b/gi;

const count = (re: RegExp, s: string) => (s.match(re) ?? []).length;

export function approvals(type: TaskType, size: Size): string[] {
  if (size === "S") return [];
  if (type === "fix") return size === "L" ? ["root-cause"] : [];
  if (type === "chore") return ["plan"];
  return size === "L" ? ["prd", "plan"] : ["plan"];
}

export function route(task: Task): Route {
  const title = task.title ?? "";
  const body = task.body ?? "";
  const labels = (task.labels ?? []).join(" ");
  const scores = {} as Record<TaskType, number>;
  for (const t of Object.keys(PATTERNS) as TaskType[]) {
    const { re, weight } = PATTERNS[t];
    const s =
      FIELD_WEIGHT.label * Math.min(count(re, labels), 2) +
      FIELD_WEIGHT.title * Math.min(count(re, title), 2) +
      FIELD_WEIGHT.body * Math.min(count(re, body), 2);
    scores[t] = s * weight;
  }
  const ranked = (Object.entries(scores) as [TaskType, number][]).sort((a, b) => b[1] - a[1]);
  const [top, topScore] = ranked[0];
  const second = ranked[1][1];
  const margin = topScore - second;
  const reasons = ranked.filter(([, s]) => s > 0).map(([t, s]) => `${t}=${s}`);

  const text = `${title} ${body}`;
  let pts = 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  pts += words > 120 ? 2 : words > 40 ? 1 : 0;
  pts += Math.min(count(RISK, text), 2);
  pts += count(BROAD, text) > 0 ? 1 : 0;
  let size: Size = pts >= 3 ? "L" : pts >= 1 ? "M" : "S";
  if (top === "new-project") size = "L";
  if (top === "chore" && size === "L") size = "M";
  if (top === "fix" && size === "L" && count(RISK, text) === 0) size = "M";

  const unclear = topScore === 0 || margin < 2;
  if (unclear) {
    return { type: "unknown", size, confidence: 0, needsHuman: true, approvals: [], reasons };
  }
  return {
    type: top,
    size,
    confidence: Math.min(1, margin / topScore),
    needsHuman: false,
    approvals: approvals(top, size),
    reasons,
  };
}
