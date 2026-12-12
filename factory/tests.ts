import { dockerRun } from "./sandbox.ts";
import type { Snapshot } from "./fix.ts";
import { runUi } from "./uitest.ts";

// Parse top-level TAP results from `node --test --test-reporter=tap`.
export function parseTap(out: string): { passed: string[]; failed: string[] } {
  const passed: string[] = [];
  const failed: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(not )?ok \d+ - (.+?)(?: # .*)?$/.exec(line);
    if (!m) continue;
    (m[1] ? failed : passed).push(m[2].trim());
  }
  return { passed, failed };
}

export function runTests(dir: string): { passed: string[]; failed: string[]; raw: string } {
  const r = dockerRun({
    dir,
    entrypoint: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=tap", "test/*.test.ts"],
  });
  const node = { ...parseTap(r.stdout), raw: r.stdout + r.stderr };
  const ui = runUi(dir); // browser specs in test/ui, when the task configured a UI: same lists, so red/green/regression treat them like any test
  return { passed: [...node.passed, ...ui.passed], failed: [...node.failed, ...ui.failed], raw: node.raw + ui.raw };
}

// Two runs; a test whose result differs between them is flaky and excluded from later comparison.
export function baseline(dir: string): Snapshot {
  const a = runTests(dir);
  const b = runTests(dir);
  const flaky = [...new Set([...a.passed, ...a.failed].filter((t) => a.failed.includes(t) !== b.failed.includes(t)))];
  return { passed: a.passed.filter((t) => !flaky.includes(t)), failed: a.failed.filter((t) => !flaky.includes(t)), flaky, sonarIssues: [] };
}
