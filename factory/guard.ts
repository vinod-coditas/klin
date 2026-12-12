// Pure guard decisions. The OpenCode plugin is a thin wrapper that calls decide(); sensors in files.ts back it up.
export interface Decision { deny: boolean; message?: string }

const DENY_SHELL: [RegExp, string][] = [
  [/\bgit\s+(push|remote|config)\b/, "git push/remote/config is not allowed in the sandbox"],
  [/\bsudo\b/, "sudo is not allowed"],
  [/\b(curl|wget)\b[^|]*\|\s*(sh|bash)\b/, "piping downloads into a shell is not allowed"],
  [/\brm\s+-\w*r\w*f?\s+(\/|~|\$HOME)(\s|$)/, "recursive delete of root/home is not allowed"],
  [/\bdocker\b/, "docker is not available to agents"],
  [/(^|\s)(\.\.\/){2,}/, "paths escaping the workspace are not allowed"],
];

// A test file or test folder, wherever the project keeps them: test/, src/test/, __tests__/, or *.test.* / *.spec.*. Locked for coders, open to testers.
export const isTestPath = (p: string): boolean => /(^|\/)(test|tests|__tests__)\//.test(p) || /\.(test|spec)\.[cm]?[tj]sx?$/.test(p);
// A path a planner may name as a unit's test file: relative, inside the project, a *.test.* file.
export const isTestFile = (p: unknown): p is string => typeof p === "string" && p.length <= 200 && /^[\w@.-]+(\/[\w@.-]+)*$/.test(p) && !p.split("/").includes("..") && /\.test\.[cm]?[tj]sx?$/.test(p);

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\/work\//, "").replace(/^\.\//, "");

// phase -> which paths an edit may touch
const EDIT_RULES: Record<string, (p: string) => boolean> = {
  reproduce: isTestPath,
  hypothesize: (p) => p.startsWith(".factory/"),
  "test-hypotheses": (p) => p.startsWith(".factory/"),
  patch: (p) => !isTestPath(p),
  // feature workflow
  spec: (p) => p.startsWith(".factory/"),
  plan: (p) => p.startsWith(".factory/"),
  "chore-plan": (p) => p.startsWith(".factory/"),
  "change-plan": (p) => p.startsWith(".factory/"),
  "app-probe": (p) => p === ".factory/app.json",
  chore: (p) => !isTestPath(p),
  architecture: (p) => p.startsWith(".factory/"),
  "e2e-test": (p) => p.startsWith("test/"),
  "unit-test": isTestPath,
  "unit-code": (p) => !isTestPath(p),
  "review-fix": (p) => !isTestPath(p),
  review: (p) => p === ".factory/review.json",
  // read-only steps
  classify: () => false,
  ask: () => false,
};

// Used by the post-step file sensor, so the hook and the sensor share one rule table.
// Fail closed: a phase with no rule may not edit anything (a typo or new phase must be added here on purpose).
export const phaseAllows = (phase: string, path: string): boolean => EDIT_RULES[phase]?.(norm(path)) ?? false;

export function decide(phase: string, action: string, resources: string[]): Decision {
  const paths = resources.map(norm);
  if (action === "shell") {
    for (const [re, message] of DENY_SHELL) if (resources.some((r) => re.test(r))) return { deny: true, message };
    return { deny: false };
  }
  if (action === "read" && paths.some((p) => /(^|\/)\.env(\.|$)/.test(p))) {
    return { deny: true, message: "reading .env files is not allowed" };
  }
  if (action === "edit") {
    if (paths.some((p) => p.startsWith(".opencode/") || p === "AGENTS.md" || /(^|\/)\.env(\.|$)/.test(p))) {
      return { deny: true, message: "harness and secret files are read-only" };
    }
    const allowed = EDIT_RULES[phase];
    if (!allowed) return { deny: true, message: `phase "${phase}" has no edit rule; edits are denied` };
    const bad = paths.find((p) => !allowed(p));
    if (bad) return { deny: true, message: `phase "${phase}" may not edit ${bad}` };
  }
  return { deny: false };
}
