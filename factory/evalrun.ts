import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { route } from "./router.ts";
import { runFix } from "./fixflow.ts";
import { runTests } from "./tests.ts";

interface Expected {
  type: string;
  rootCause: { file: string; symbol: string };
  mustStillPass: string[];
}

export interface Score {
  fixture: string;
  routed: boolean;
  fixed: boolean;
  rootCauseFile: boolean; // the patch touched the planted file
  rootCauseNamed: boolean; // the confirmed hypothesis names the planted symbol
  noRegression: boolean; // independent re-run: every must-still-pass test passes
  sonar: "checked" | "skipped";
  cycles: number;
  seconds: number;
  pass: boolean;
}

// Scores a finished run against expected.json. Re-runs the tests itself rather than trusting the factory's own verdict.
export async function evalFixture(root: string, name: string): Promise<Score> {
  const dir = `${root}/${name}`;
  const task = JSON.parse(readFileSync(`${dir}/task.json`, "utf8"));
  const exp: Expected = JSON.parse(readFileSync(`${dir}/expected.json`, "utf8"));
  const routed = route(task).type === exp.type;
  const r = await runFix({ src: dir, task });
  const fixed = r.status === "fixed";
  const confirmed = r.hypotheses.find((h) => h.status === "confirmed");
  const rootCauseFile = r.changed.includes(exp.rootCause.file);
  const rootCauseNamed = !!confirmed && confirmed.cause.includes(exp.rootCause.symbol);
  const after = r.workDir ? runTests(r.workDir) : { passed: [] as string[], failed: [] as string[] };
  const noRegression = exp.mustStillPass.every((t) => after.passed.includes(t));
  return {
    fixture: name, routed, fixed, rootCauseFile, rootCauseNamed, noRegression,
    sonar: r.sonar ?? "skipped", cycles: r.cycles, seconds: r.seconds,
    pass: routed && fixed && rootCauseFile && noRegression, // naming the symbol is reported, not required
  };
}

export async function evalAll(root = "evals/fixtures", only?: string): Promise<Score[]> {
  const names = readdirSync(root).filter((n) => !only || n === only);
  const scores: Score[] = [];
  for (const n of names) scores.push(await evalFixture(root, n)); // sequential: one container set at a time
  mkdirSync("evals/results", { recursive: true });
  writeFileSync(`evals/results/${new Date().toISOString().replace(/[:.]/g, "-")}.json`, JSON.stringify(scores, null, 2));
  return scores;
}

export function table(scores: Score[]): string {
  const yn = (b: boolean) => (b ? "yes" : "NO ");
  const rows = scores.map((s) => `${s.fixture.padEnd(16)} route=${yn(s.routed)} fixed=${yn(s.fixed)} file=${yn(s.rootCauseFile)} named=${yn(s.rootCauseNamed)} noreg=${yn(s.noRegression)} sonar=${s.sonar} cycles=${s.cycles} ${s.seconds.toFixed(0)}s  ${s.pass ? "PASS" : "FAIL"}`);
  const passed = scores.filter((s) => s.pass).length;
  return [...rows, `${passed}/${scores.length} passed`].join("\n");
}
