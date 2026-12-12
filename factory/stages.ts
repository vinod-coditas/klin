// Reporting stages: the one list every workflow (fix, feature, chore, new-project) reports against, and the one map from a workflow's own
// step names to those stages. Nothing else decides what the big screen shows. A step name that is not here fails report.test.ts.
export const STAGES = ["understand", "plan", "test-first", "build", "verify", "review", "ship"] as const;
export type Stage = (typeof STAGES)[number];

// Agent phases (what runtime.step() is told) and orchestrator steps (what runtime.audit() logs) share one namespace.
const MAP: Record<string, Stage> = {
  // understand: set up, read the code, record what passes today, turn the request into a spec
  router: "understand", git: "understand", ui: "understand", install: "understand", "app-detect": "understand", "app-probe": "understand",
  baseline: "understand", "checks-baseline": "understand", "sonar-baseline": "understand",
  spec: "understand", "approve-spec": "understand", questions: "understand",
  // plan: units, architecture, hypotheses, change requests
  plan: "plan", "approve-plan": "plan", architecture: "plan", "approve-architecture": "plan", "chore-plan": "plan",
  "change-plan": "plan", "approve-change": "plan", "change-decision": "plan", "change-applied": "plan",
  hypothesize: "plan", "test-hypotheses": "plan",
  // test-first: the failing test that proves the work is needed
  reproduce: "test-first", "unit-test": "test-first", "e2e-test": "test-first", red: "test-first", "e2e-red": "test-first",
  // build: the code that makes it pass
  patch: "build", "unit-code": "build", chore: "build", green: "build", "chore-green": "build",
  // verify: the gates that decide whether the whole change may stand
  "final-gate": "verify", "regression-diff": "verify", "sonar-verify": "verify",
  review: "review", "review-fix": "review",
  push: "ship",
};

// Known steps that never move the stage by themselves (see stageFor for commit).
const KEEP = new Set(["agent-start", "checks", "commit", "resume", "interrupted", "result", "ask"]);
export const KNOWN_STEPS: ReadonlySet<string> = new Set([...Object.keys(MAP), ...KEEP]);

// The stage after `step`. A unit's commit happens in the middle of the build loop, so a commit only means "ship" once the review has happened;
// project checks run after every unit and during the final gate, so they stay in whatever stage is current.
export function stageFor(step: string, current: Stage | undefined, reviewed: boolean): Stage {
  if (step === "commit") return reviewed ? "ship" : (current ?? "understand");
  return MAP[step] ?? current ?? "understand";
}
export const isReviewStep = (step: string): boolean => step === "review" || step === "review-fix";
