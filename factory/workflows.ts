import type { TaskType } from "./router.ts";

// Fixed step order per task type. The orchestrator runs these; agents never choose the next step.
export const WORKFLOWS: Record<TaskType, string[]> = {
  fix: ["baseline", "reproduce", "hypothesize", "test-hypotheses", "patch", "verify", "regression-diff", "pr"],
  feature: ["requirements", "spec", "plan", "units", "unit-loop", "integration-tests", "pr"],
  "new-project": ["requirements", "prd", "architecture", "plan", "units", "unit-loop", "e2e-tests", "pr"],
  chore: ["characterization-tests", "change", "verify", "regression-diff", "pr"],
};
