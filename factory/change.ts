import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { isTestFile } from "./guard.ts";
import type { Unit } from "./featureflow.ts";

// Pure pieces of change-request handling (the orchestration is in featureflow.ts).
const KEEP = new Set([".factory", ".opencode", ".git", "node_modules"]); // never part of a rollback copy (see runtime.saveCopy)

// Put `work` exactly back to the `pre` copy taken before the interrupted step. Run scratch and the harness stay as they are.
export function rollbackTo(pre: string, work: string): void {
  for (const e of readdirSync(work)) if (!KEEP.has(e)) rmSync(resolve(work, e), { recursive: true, force: true });
  cpSync(pre, work, { recursive: true });
}

// What the delta planner writes to .factory/change-plan.json. `units` is everything still to build for this change: new units, and
// replacements for planned units that have not started (finished and in-flight units are fixed and never listed).
export interface ChangePlan {
  restart?: boolean; reason?: string;
  obsoletes?: { test: string; why: string }[]; // existing, currently passing tests the change makes wrong
  rewrites?: string[]; // existing test files the tester may rewrite because of that (a human must approve)
  units: { title: string; acceptance: string[]; dependsOn?: string[]; ui?: boolean; testDir?: string }[]; // testDir: the package's existing test folder (workspaces only)
}

export function validChangePlan(p: unknown, known: Set<string>, fileExists: (path: string) => boolean, maxUnits: number): string | undefined {
  const c = p as ChangePlan;
  if (!c || typeof c !== "object" || !Array.isArray(c.units)) return "change-plan.json must be an object with a `units` array";
  if (c.restart) return typeof c.reason === "string" && c.reason.trim() ? undefined : "restart needs a `reason`";
  if (c.units.length > maxUnits) return `at most ${maxUnits} units`;
  for (const u of c.units) if (!u || typeof u.title !== "string" || !u.title.trim() || !Array.isArray(u.acceptance) || !u.acceptance.length || u.acceptance.some((a) => typeof a !== "string")) return "every unit needs a title and acceptance[]";
  const ob = c.obsoletes ?? [], rw = c.rewrites ?? [];
  for (const o of ob) {
    if (!o || typeof o.test !== "string" || typeof o.why !== "string" || !o.why.trim()) return "every obsolete test needs `test` and `why`";
    if (!known.has(o.test)) return `obsolete test "${o.test}" is not a currently passing test; use the exact name from the list`;
  }
  for (const f of rw) if (typeof f !== "string" || !isTestFile(f) || !fileExists(f)) return `rewrite target "${f}" must be an existing test file (*.test.ts)`;
  if ((ob.length || rw.length) && !(ob.length && rw.length)) return "obsoletes and rewrites go together: name the tests that become wrong and the files that must change";
  if (rw.length && !c.units.length) return "rewriting tests needs at least one unit to carry the new behaviour";
  return undefined;
}

// Ids and test files are assigned here, never by the planner: they cannot collide with units that already ran (resume keys on them).
export function deltaUnits(changeId: string, plan: ChangePlan): Unit[] {
  const ids = plan.units.map((_, i) => `${changeId}u${i + 1}`);
  return plan.units.map((u, i) => ({
    id: ids[i], title: u.title.trim(), acceptance: u.acceptance, testFile: `${u.testDir && isTestFile(`${u.testDir}/x.test.ts`) ? u.testDir : "test"}/${ids[i]}.test.ts`,
    ...(u.ui === true ? { ui: true } : {}),
    ...(u.dependsOn?.length ? { dependsOn: u.dependsOn.filter((d) => ids.slice(0, i).includes(d)) } : {}),
    ...(plan.rewrites?.length ? { rewrites: plan.rewrites } : {}),
  }));
}

export function describeChange(changeId: string, text: string, fixed: Unit[], add: Unit[], plan: ChangePlan): string {
  const lines = [`Change request ${changeId}: ${text}`, "", `Kept as they are (finished or in progress): ${fixed.map((u) => u.id).join(", ") || "none"}`, "", "Work to do for this change:"];
  if (!add.length) lines.push("  (no new units)");
  for (const u of add) lines.push(`  ${u.id}: ${u.title}`, ...u.acceptance.map((a) => `     - ${a}`));
  if (plan.obsoletes?.length) {
    lines.push("", "EXISTING TESTS THAT BECOME OBSOLETE (a human must approve; --auto cannot):", ...plan.obsoletes.map((o) => `  - ${o.test}: ${o.why}`));
    lines.push(`Test files the tester may rewrite: ${plan.rewrites?.join(", ")}`);
  }
  return lines.join("\n");
}
