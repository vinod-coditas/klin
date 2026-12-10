// Guards for the hypothesis-driven fix workflow. The orchestrator calls these; agents cannot skip them.
export type HStatus = "open" | "confirmed" | "rejected";
export interface Hypothesis {
  id: string;
  cause: string;
  prediction: string; // falsifiable: "if true, X shows Y"
  status: HStatus;
  evidence?: string;
  patchAttempted?: boolean;
}
export interface Snapshot {
  passed: string[]; // test ids
  failed: string[];
  flaky: string[]; // differed between two baseline runs; excluded from comparison
  sonarIssues: string[]; // issue keys in changed files
}
export interface FixState {
  baseline?: Snapshot;
  failingTest?: { id: string; output: string };
  hypotheses: Hypothesis[];
  cycles: number;
  maxCycles: number;
}

export const newFixState = (maxCycles = 2): FixState => ({ hypotheses: [], cycles: 0, maxCycles });

export function canPatch(s: FixState): { ok: boolean; reason?: string } {
  if (!s.baseline) return { ok: false, reason: "no baseline recorded" };
  if (!s.failingTest) return { ok: false, reason: "no failing repro test recorded" };
  const confirmed = s.hypotheses.filter((h) => h.status === "confirmed");
  if (confirmed.length !== 1) return { ok: false, reason: `need exactly one confirmed hypothesis, have ${confirmed.length}` };
  if (!confirmed[0].evidence) return { ok: false, reason: "confirmed hypothesis has no evidence" };
  if (confirmed[0].patchAttempted) return { ok: false, reason: "hypothesis already had its one patch attempt" };
  return { ok: true };
}

export function recordPatch(s: FixState): void {
  const g = canPatch(s);
  if (!g.ok) throw new Error(`patch refused: ${g.reason}`);
  s.hypotheses.find((h) => h.status === "confirmed")!.patchAttempted = true;
}

// Verification failed: the patched hypothesis is rejected with the failure as evidence.
export function onVerifyFailed(s: FixState, failure: string): "hypothesize" | "escalate" {
  const h = s.hypotheses.find((x) => x.status === "confirmed" && x.patchAttempted);
  if (h) {
    h.status = "rejected";
    h.evidence = `${h.evidence ?? ""}\nverification failed: ${failure}`.trim();
  }
  s.cycles += 1;
  return s.cycles >= s.maxCycles ? "escalate" : "hypothesize";
}

export interface Diff {
  ok: boolean;
  fixed: string[];
  newlyFailing: string[];
  newSonarIssues: string[];
  reproPasses: boolean;
}

export function regressionDiff(before: Snapshot, after: Snapshot, reproId: string): Diff {
  const flaky = new Set([...before.flaky, ...after.flaky]);
  const beforeFailed = new Set(before.failed);
  const newlyFailing = after.failed.filter((t) => !beforeFailed.has(t) && !flaky.has(t));
  const afterFailed = new Set(after.failed);
  const reproPasses = after.passed.includes(reproId) && !afterFailed.has(reproId);
  // the repro test is new, so it is not in before.failed; count it as fixed when it now passes
  const fixed = [...new Set([...before.failed, ...(reproPasses ? [reproId] : [])])].filter((t) => !afterFailed.has(t) && !flaky.has(t));
  const beforeSonar = new Set(before.sonarIssues);
  const newSonarIssues = after.sonarIssues.filter((k) => !beforeSonar.has(k));
  return { ok: reproPasses && newlyFailing.length === 0 && newSonarIssues.length === 0, fixed, newlyFailing, newSonarIssues, reproPasses };
}
