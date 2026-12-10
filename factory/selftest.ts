import { appendFileSync, cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyze, setup, sonarUp } from "./sonar.ts";
import { regressionDiff } from "./fix.ts";
import type { Snapshot } from "./fix.ts";

// Integration check for the Sonar gate: a clean fix must pass, a sloppy change must be blocked.
// Needs SonarQube UP. Uses a throwaway copy of seeded-bug-1.
export async function sonarGateSelftest(): Promise<{ cleanOk: boolean; sloppyBlocked: boolean; newIssues: string[] }> {
  if (!(await sonarUp())) throw new Error("SonarQube is not UP");
  const cfg = await setup();
  const dir = resolve(".factory/selftest");
  rmSync(dir, { recursive: true, force: true });
  cpSync("evals/fixtures/seeded-bug-1", dir, { recursive: true });
  const key = `selftest-${Date.now()}`;
  const snap = (issues: { key: string }[]): Snapshot => ({ passed: ["repro"], failed: [], flaky: [], sonarIssues: issues.map((i) => i.key) });

  const base = snap(await analyze(dir, key, cfg));

  const price = resolve(dir, "src/price.ts");
  writeFileSync(price, readFileSync(price, "utf8").replace("qty > BULK_THRESHOLD", "qty >= BULK_THRESHOLD"));
  const clean = regressionDiff(base, snap(await analyze(dir, key, cfg)), "repro");

  appendFileSync(price, "\nexport function sloppy(a: number): string {\n  var unused = 42;\n  if (a === 1) { return 'same'; } else { return 'same'; }\n}\n");
  const sloppyIssues = await analyze(dir, key, cfg);
  const sloppy = regressionDiff(base, snap(sloppyIssues), "repro");

  return {
    cleanOk: clean.ok,
    sloppyBlocked: !sloppy.ok && sloppy.newSonarIssues.length > 0,
    newIssues: sloppyIssues.filter((i: any) => sloppy.newSonarIssues.includes(i.key)).map((i: any) => `${i.rule} ${i.where}`),
  };
}
