import { readFileSync } from "node:fs";
import { route } from "./router.ts";
import type { Route, Task } from "./router.ts";

export interface RouterTask { title: string; body?: string; labels?: string[]; expect: string }

// Scores the rules-first router on labelled tasks. `unknown` is the correct answer for vague tasks (they must go to a human, not be guessed).
export function routerEval(path = "evals/router/tasks.json", classify: (t: Task) => Route = route) {
  const tasks: RouterTask[] = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
  const wrong: { title: string; expect: string; got: string; reasons: string[] }[] = [];
  const confusion: Record<string, Record<string, number>> = {};
  for (const t of tasks) {
    const r = classify({ title: t.title, body: t.body, labels: t.labels });
    const got = r.needsHuman ? "unknown" : r.type;
    (confusion[t.expect] ??= {})[got] = (confusion[t.expect][got] ?? 0) + 1;
    if (got !== t.expect) wrong.push({ title: t.title, expect: t.expect, got, reasons: r.reasons });
  }
  // the costly mistake is confidently routing a task to the wrong workflow; sending a clear task to a human only costs a prompt
  const confidentWrong = wrong.filter((w) => w.got !== "unknown").length;
  return { total: tasks.length, correct: tasks.length - wrong.length, confidentWrong, wrong, confusion };
}
