import { createInterface } from "node:readline/promises";

// Human-in-the-loop over the CLI. auto = the operator opted out of prompts (demo/eval), so gates pass and are logged as auto.
// Not auto and no terminal attached = no human available: callers must escalate, never guess.
export type Mode = "auto" | "human" | "unavailable";

const interactive = () => Boolean(process.stdin.isTTY);

export async function approve(auto: boolean, gate: string, summary: string): Promise<{ approved: boolean; feedback?: string; mode: Mode }> {
  if (auto) return { approved: true, mode: "auto" };
  if (!interactive()) return { approved: false, mode: "unavailable" };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\n=== Approval needed: ${gate} ===\n${summary}\n`);
    const a = (await rl.question("Approve? [y = yes / anything else = feedback for the agent]: ")).trim();
    if (/^y(es)?$/i.test(a)) return { approved: true, mode: "human" };
    return { approved: false, feedback: a || "rejected without comment", mode: "human" };
  } finally {
    rl.close();
  }
}

export async function ask(auto: boolean, questions: string[]): Promise<{ answers?: string[]; mode: Mode }> {
  if (!questions.length) return { answers: [], mode: "auto" };
  if (auto) return { answers: questions.map(() => "(no human in the loop: proceed with your stated assumption)"), mode: "auto" };
  if (!interactive()) return { mode: "unavailable" };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answers: string[] = [];
    for (const q of questions) answers.push((await rl.question(`\nAgent question: ${q}\n> `)).trim());
    return { answers, mode: "human" };
  } finally {
    rl.close();
  }
}
