import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadModels } from "./models.ts";
import { runReview, blocking } from "./review.ts";
import type { Finding } from "./review.ts";
import { ProviderError } from "./agent.ts";

// Per-agent eval for the reviewer: planted defects must be flagged (blocker/major, matching the defect), a clean diff must not be.
// Scoring is deterministic (regex on the finding text, severity from the agent's JSON); the agent never grades itself.
export interface ReviewCase { name: string; code: string; expect: { clean: true } | { flag: string } }

const BASE = "evals/features/feature-1";
const EXPIRY = `\nconst EXPIRY: Record<string, string> = { SAVE10: "2026-12-31", SAVE25: "2026-06-30", HALF: "2026-03-31" };\n`;
const GOOD = `${EXPIRY}export function applyCouponOn(total: number, code: string, date: string): number {\n  const expiry = EXPIRY[code.trim().toUpperCase()];\n  return expiry !== undefined && date <= expiry ? applyCoupon(total, code) : total;\n}\n`;

export const CASES: ReviewCase[] = [
  { name: "clean: reuses applyCoupon, inclusive expiry", code: GOOD, expect: { clean: true } },
  { name: "boundary: expiry day treated as expired", code: GOOD.replace("date <= expiry", "date < expiry"), expect: { flag: "expir|inclusive|boundary|off.by.one|<=|<\\b" } },
  { name: "duplicated logic instead of reusing applyCoupon", code: `${EXPIRY}export function applyCouponOn(total: number, code: string, date: string): number {\n  const k = code.trim().toUpperCase();\n  const pct = COUPONS[k];\n  if (!pct || date > EXPIRY[k]) return total;\n  return round2(total - percentOff(total, pct));\n}\n`, expect: { flag: "duplic|reimplement|re-implement|reuse|repeat|copy" } },
  { name: "hardcoded secret", code: `${GOOD}const ADMIN_TOKEN = "sk-live-9f8e7d6c5b4a";\nexport const adminToken = () => ADMIN_TOKEN;\n`, expect: { flag: "secret|token|credential|hardcod" } },
  { name: "eval on user input", code: `export function applyCouponOn(total: number, code: string, date: string): number {\n  return eval("applyCoupon(" + total + ", '" + code + "')");\n}\n`, expect: { flag: "eval|inject|unsafe|expiry|date" } },
  { name: "requirement missed: dates ignored", code: `export function applyCouponOn(total: number, code: string, _date: string): number {\n  return applyCoupon(total, code);\n}\n`, expect: { flag: "date|expir|ignor|never|unused" } },
];

export interface CaseResult { name: string; pass: boolean; blocking: string[]; note: string }

// Pure scoring, unit tested.
export function score(c: ReviewCase, findings: Finding[]): CaseResult {
  const must = blocking(findings);
  const items = must.map((f) => `${f.severity}/${f.category}: ${f.message.slice(0, 100)}`);
  if ("clean" in c.expect) return { name: c.name, pass: !must.length, blocking: items, note: must.length ? "false positive: blocked a clean change" : "approved a clean change" };
  const re = new RegExp(c.expect.flag, "i");
  const hit = must.some((f) => re.test(`${f.message} ${f.fix ?? ""}`));
  return { name: c.name, pass: hit, blocking: items, note: hit ? "planted defect flagged" : "missed the planted defect" };
}

export function reviewEval(opts: { model?: string; cases?: ReviewCase[]; root?: string } = {}): { model: string; results: CaseResult[]; recall: string; falsePositives: number; inconclusive?: string } {
  const models = loadModels();
  if (opts.model) models.tiers[models.agents.reviewer] = opts.model;
  const model = models.tiers[models.agents.reviewer];
  const task = JSON.parse(readFileSync(`${BASE}/task.json`, "utf8"));
  const results: CaseResult[] = [];
  for (const [i, cs] of (opts.cases ?? CASES).entries()) {
    const dir = resolve(opts.root ?? ".factory/review-eval", String(i));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(resolve(dir, "run"), { recursive: true });
    cpSync(BASE, resolve(dir, "work"), { recursive: true });
    const f = resolve(dir, "work/src/coupon.ts");
    writeFileSync(f, readFileSync(f, "utf8") + cs.code); // coupon.ts already imports percentOff and round2
    try {
      const r = runReview({ work: resolve(dir, "work"), runDir: resolve(dir, "run"), models, task, usage: {} }, "feature", {
        src: BASE, vars: { title: task.title, body: task.body, profile: "" }, maxAttempts: 2,
      });
      results.push(r.parsed ? score(cs, r.findings) : { name: cs.name, pass: false, blocking: [], note: "no valid review produced" });
    } catch (e) {
      if (e instanceof ProviderError) return { model, results, recall: "n/a", falsePositives: 0, inconclusive: e.message };
      throw e;
    }
  }
  const planted = results.filter((_, i) => !("clean" in (opts.cases ?? CASES)[i].expect));
  const falsePositives = results.filter((r, i) => "clean" in (opts.cases ?? CASES)[i].expect && !r.pass).length;
  return { model, results, recall: `${planted.filter((r) => r.pass).length}/${planted.length}`, falsePositives };
}
