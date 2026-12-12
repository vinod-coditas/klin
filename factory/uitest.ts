import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dockerRun } from "./sandbox.ts";

// Real-browser UI tests: the Playwright CLI drives headless Chromium inside the sandbox container (no network; the app under test runs in the
// same container on localhost). Specs live in test/ui/<unit>.spec.ts, so every rule that protects test/ (locked from the coder, red then green,
// regression gate) covers them with no special cases. Results are merged into runTests() under the names "ui: <file> › <test>".
export interface UiConfig { command: string; url: string }
export const UI_ERROR = "ui: browser tests could not run"; // an infrastructure failure is never a "red" test
export const UI_SPECS = "test/ui";
export const UI_CONFIG = ".factory/playwright.config.ts";
const REPORT = ".factory/ui-report.json";
const RESULTS = ".factory/ui-results";

export function validUi(x: unknown): x is UiConfig {
  const u = x as UiConfig | undefined;
  return !!u && typeof u.command === "string" && u.command.trim().length > 0 && u.command.length <= 300
    && typeof u.url === "string" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?(\/\S*)?$/.test(u.url);
}

const registered = new Map<string, UiConfig>();
export const registerUi = (work: string, ui: UiConfig | undefined): void => { if (ui) registered.set(resolve(work), ui); else registered.delete(resolve(work)); };
export const uiFor = (work: string): UiConfig | undefined => registered.get(resolve(work));

// The config is generated, never taken from the work copy: JSON.stringify escapes the values, and it is rewritten before every orchestrator
// run so an agent cannot change how the specs are run.
export function configText(ui: UiConfig): string {
  return `import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "/work/${UI_SPECS}", testMatch: "**/*.spec.ts",
  outputDir: "/work/${RESULTS}", timeout: 30_000, retries: 0, workers: 1, fullyParallel: false,
  reporter: [["json", { outputFile: "/work/${REPORT}" }], ["list"]],
  use: { headless: true, baseURL: ${JSON.stringify(ui.url)}, screenshot: "only-on-failure", trace: "retain-on-failure", video: "off",
    launchOptions: { args: ["--no-sandbox", "--disable-dev-shm-usage"] } },
  webServer: { command: ${JSON.stringify(ui.command)}, url: ${JSON.stringify(ui.url)}, cwd: "/work", reuseExistingServer: false, timeout: 60_000 },
});
`;
}
export function writeUiConfig(work: string, ui: UiConfig): void {
  mkdirSync(resolve(work, ".factory"), { recursive: true });
  writeFileSync(resolve(work, UI_CONFIG), configText(ui));
}

export function hasUiSpecs(dir: string): boolean {
  const d = resolve(dir, UI_SPECS);
  if (!existsSync(d)) return false;
  const walk = (p: string): boolean => readdirSync(p, { withFileTypes: true }).some((e) => (e.isDirectory() ? walk(resolve(p, e.name)) : /\.spec\.ts$/.test(e.name)));
  return walk(d);
}

interface PwSpec { title: string; ok?: boolean; tests?: { status?: string; results?: { status?: string }[] }[] }
interface PwSuite { title?: string; file?: string; suites?: PwSuite[]; specs?: PwSpec[] }
// Playwright's JSON report -> test names. A skipped test is neither passed nor failed.
export function parsePlaywright(report: { suites?: PwSuite[] }): { passed: string[]; failed: string[] } {
  const passed: string[] = [], failed: string[] = [];
  const walk = (s: PwSuite, file: string, path: string[]) => {
    const f = s.file ?? file;
    const here = s.title && s.title !== f ? [...path, s.title] : path; // the file-level suite is titled with the file name
    for (const sp of s.specs ?? []) {
      const st = sp.tests?.map((t) => t.status ?? "") ?? [];
      if (st.length && st.every((x) => x === "skipped")) continue;
      (sp.ok ? passed : failed).push(`ui: ${[f, ...here, sp.title].filter(Boolean).join(" › ")}`);
    }
    for (const c of s.suites ?? []) walk(c, f, here);
  };
  for (const s of report.suites ?? []) walk(s, s.file ?? s.title ?? "", []);
  return { passed, failed };
}

const SCRIPT = `mkdir -p node_modules/@playwright && { [ -e node_modules/@playwright/test ] || ln -sfn "$(npm root -g)/@playwright/test" node_modules/@playwright/test; } && rm -f ${REPORT} && playwright test --config ${UI_CONFIG}`;

// Runs every spec in test/ui. No UI configured for this work copy = nothing to run (a unit that needs the browser is refused earlier).
export function runUi(dir: string): { passed: string[]; failed: string[]; raw: string } {
  const ui = uiFor(dir);
  if (!ui || !hasUiSpecs(dir)) return { passed: [], failed: [], raw: "" };
  writeUiConfig(dir, ui);
  rmSync(resolve(dir, RESULTS), { recursive: true, force: true });
  const r = dockerRun({ dir, entrypoint: "sh", args: ["-c", SCRIPT], timeoutMs: 300_000, label: "browser tests" });
  const raw = `${r.stdout}${r.stderr}`;
  let rep: { suites?: PwSuite[] } | undefined;
  try { rep = JSON.parse(readFileSync(resolve(dir, REPORT), "utf8")); } catch { /* no report: the run itself failed */ }
  // Keep screenshots and traces next to the run's other records (only inside a real run folder: its work copy sits beside run.json).
  const runDir = resolve(dir, "..");
  if (existsSync(resolve(runDir, "run.json")) && existsSync(resolve(dir, RESULTS))) {
    const n = existsSync(resolve(runDir, "ui")) ? readdirSync(resolve(runDir, "ui")).length + 1 : 1;
    cpSync(resolve(dir, RESULTS), resolve(runDir, "ui", String(n).padStart(3, "0")), { recursive: true });
  }
  if (!rep) return { passed: [], failed: [UI_ERROR], raw };
  return { ...parsePlaywright(rep), raw };
}
