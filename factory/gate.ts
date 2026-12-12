import { approve, confirm } from "./human.ts";
import type { Verdict } from "./human.ts";
import type { Route, TaskType } from "./router.ts";

export const MAX_REVISIONS = 2;

// An approval gate with revision. Approved -> undefined. Otherwise the reason to stop the run.
// Feedback re-runs the producing step (`redo`) and shows the new text, at most MAX_REVISIONS times; every round is recorded.
export async function reviewGate(o: {
  auto: boolean; name: string; read: () => string;
  redo: (feedback: string) => string | undefined | Promise<string | undefined>; // returns a stop reason if the revision failed
  record: (g: Verdict, shown: string, revision: number) => void;
  maxRevisions?: number;
}): Promise<string | undefined> {
  const max = o.maxRevisions ?? MAX_REVISIONS;
  for (let rev = 0; ; rev++) {
    const text = o.read();
    const g = await approve(o.auto, o.name, text, { n: rev, max });
    o.record(g, text, rev);
    if (g.approved) return undefined;
    if (g.mode === "unavailable") return `${o.name} approval needed, no human available`;
    if (g.quit) return `${o.name} approval stopped by the operator (resume the run to review it again)`;
    if (rev >= max) return `${o.name} still not approved after ${max} revisions; last feedback: ${g.feedback}`;
    const stop = await o.redo(g.feedback ?? "");
    if (stop) return stop;
  }
}

// The operator chose the workflow by running its command; the router is the safety net, not the boss.
//  - router agrees: go.
//  - router unsure (unknown): ask in a terminal; --auto means the command itself is the answer.
//  - router says another type: only an interactive "yes" overrides it; --auto never does.
export async function routerGate(kind: TaskType, rt: Route, auto: boolean): Promise<{ ok: boolean; reason?: string; note?: string }> {
  if (rt.type === kind) return { ok: true };
  const why = rt.reasons.join(", ") || "no signal";
  if (rt.type === "unknown") {
    const c = await confirm(auto, `The router cannot tell what this task is (${why}). Run it as a ${kind}?`, true);
    return c.yes ? { ok: true, note: `router unsure (${why}); proceeding as ${kind} (${c.mode})` }
      : { ok: false, reason: c.mode === "unavailable" ? `router unsure (${why}) and no human available to confirm` : `router unsure (${why}); declined to run as ${kind}` };
  }
  const c = await confirm(auto, `The router reads this task as a ${rt.type} (${why}), but you ran ${kind}. Continue as ${kind}?`, false);
  return c.yes ? { ok: true, note: `router says ${rt.type}; operator confirmed ${kind}` }
    : { ok: false, reason: `router: type=${rt.type}, expected ${kind} (${why})` };
}
