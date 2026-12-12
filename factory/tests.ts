import { dockerRun } from "./sandbox.ts";
import type { Snapshot } from "./fix.ts";
import { runUi } from "./uitest.ts";
import { detectStack, writePrep, prep } from "./workspace.ts";
import type { Stack } from "./workspace.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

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

// A test that is not a test: the tests could not run at all (shared package did not build, database did not start, vitest crashed). Never counted as a red test.
export const TEST_ERROR = "test environment: the tests could not run";
export let lastRaw = ""; // output of the latest test run, for the audit log when it could not run

// vitest --reporter=json -> test names "<file> › <full name>". A file that fails to load (for example it imports code that does not exist yet) counts as one failed test.
export function parseVitest(json: string): { passed: string[]; failed: string[] } {
  const passed: string[] = [], failed: string[] = [];
  let j: { testResults?: { name?: string; status?: string; assertionResults?: { fullName?: string; title?: string; status?: string }[] }[] };
  try { j = JSON.parse(json); } catch { return { passed, failed }; }
  for (const f of j.testResults ?? []) {
    const file = String(f.name ?? "").replace(/\\/g, "/").replace(/^.*?\/work\//, "");
    const as = f.assertionResults ?? [];
    if (!as.length && f.status === "failed") failed.push(`${file} › (the test file failed to run)`);
    for (const a of as) { const n = `${file} › ${a.fullName ?? a.title}`; if (a.status === "passed") passed.push(n); else if (a.status === "failed") failed.push(n); }
  }
  return { passed, failed };
}

// One container for all vitest packages: prep (shared packages, env, database) once, then each package's tests; results come back as JSON files in .factory/.
function runVitest(dir: string, st: Stack): { passed: string[]; failed: string[]; raw: string } {
  const exec = st.pm === "pnpm" ? "pnpm exec" : st.pm === "yarn" ? "yarn" : "npx --no-install";
  const dirs = st.vitest.filter((d) => /^[\w./@-]+$/.test(d));
  for (let i = 0; i < dirs.length; i++) rmSync(resolve(dir, ".factory", `vitest-${i}.json`), { force: true });
  const script = `${prep("full")} || { echo "[prep failed]"; exit 0; }\n` + dirs.map((d, i) => `(cd '${d}' && ${exec} vitest run --reporter=json --outputFile=/work/.factory/vitest-${i}.json 2>&1 | tail -n 60)`).join("\n");
  const r = dockerRun({ dir, label: "run tests (vitest)", entrypoint: "sh", args: ["-c", script], timeoutMs: 600_000 });
  const raw = r.stdout + r.stderr, out = { passed: [] as string[], failed: [] as string[], raw };
  if (raw.includes("[prep failed]")) { out.failed.push(TEST_ERROR); return out; }
  dirs.forEach((_, i) => {
    const f = resolve(dir, ".factory", `vitest-${i}.json`);
    if (!existsSync(f)) { out.failed.push(TEST_ERROR); return; }
    const p = parseVitest(readFileSync(f, "utf8"));
    out.passed.push(...p.passed); out.failed.push(...p.failed);
  });
  return out;
}

export function runTests(dir: string): { passed: string[]; failed: string[]; raw: string } {
  const st = detectStack(dir);
  if (st.vitest.length) {
    writePrep(dir, st);
    const v = runVitest(dir, st);
    const ui = runUi(dir);
    lastRaw = v.raw + ui.raw;
    return { passed: [...v.passed, ...ui.passed], failed: [...v.failed, ...ui.failed], raw: lastRaw };
  }
  const r = dockerRun({
    dir, label: "run tests",
    entrypoint: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=tap", "test/*.test.ts"],
  });
  const node = { ...parseTap(r.stdout), raw: r.stdout + r.stderr };
  const ui = runUi(dir); // browser specs in test/ui, when the task configured a UI: same lists, so red/green/regression treat them like any test
  lastRaw = node.raw + ui.raw;
  return { passed: [...node.passed, ...ui.passed], failed: [...node.failed, ...ui.failed], raw: lastRaw };
}

// Two runs; a test whose result differs between them is flaky and excluded from later comparison.
export function baseline(dir: string): Snapshot {
  const a = runTests(dir);
  const b = runTests(dir);
  const flaky = [...new Set([...a.passed, ...a.failed].filter((t) => a.failed.includes(t) !== b.failed.includes(t)))];
  return { passed: a.passed.filter((t) => !flaky.includes(t)), failed: a.failed.filter((t) => !flaky.includes(t)), flaky, sonarIssues: [] };
}
