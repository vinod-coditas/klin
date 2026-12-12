import { createInterface } from "node:readline/promises";

// Human-in-the-loop over the CLI. auto = the operator opted out of prompts (demo/eval), so gates pass and are logged as auto.
// Not auto and no terminal attached = no human available: callers must escalate, never guess.
export type Mode = "auto" | "human" | "unavailable";
export interface Verdict { approved: boolean; feedback?: string; quit?: boolean; mode: Mode }

// Test seam: a scripted prompter stands in for the terminal. null = the operator closed the prompt (Ctrl+C / Ctrl+D).
type Prompter = (question: string) => Promise<string | null>;
let prompter: Prompter | undefined;
export const setPrompter = (p: Prompter | undefined): void => { prompter = p; };

const interactive = () => prompter !== undefined || Boolean(process.stdin.isTTY);

async function prompt(question: string): Promise<string | null> {
  if (prompter) return prompter(question);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string | null>((resolve) => {
      rl.once("close", () => resolve(null)); // Ctrl+D
      rl.once("SIGINT", () => { resolve(null); rl.close(); }); // Ctrl+C: stop cleanly instead of hanging
      rl.question(question).then((a) => resolve(a.trim()), () => resolve(null));
    });
  } finally { rl.close(); }
}

const SHOW_MAX = 3000;
const bar = (s: string) => `\n${"-".repeat(3)} ${s} ${"-".repeat(Math.max(3, 64 - s.length))}`;

export async function approve(auto: boolean, gate: string, summary: string, round?: { n: number; max: number }): Promise<Verdict> {
  if (auto) return { approved: true, mode: "auto" };
  if (!interactive()) return { approved: false, mode: "unavailable" };
  const shown = summary.length > SHOW_MAX ? `${summary.slice(0, SHOW_MAX)}\n... (${summary.length - SHOW_MAX} more characters; the full text is saved under the run folder's reviews/)` : summary;
  const rev = round && round.n > 0 ? ` (revision ${round.n} of ${round.max})` : "";
  console.log(`${bar(`Approval needed: ${gate}${rev}`)}\n${shown}\n${bar("")}`);
  const a = await prompt("[y] approve   [q] stop here   or type feedback to have the agent revise it\n> ");
  if (a === null || /^q(uit)?$/i.test(a)) return { approved: false, quit: true, mode: "human" };
  if (/^y(es)?$/i.test(a)) return { approved: true, mode: "human" };
  return { approved: false, feedback: a || "rejected without comment", mode: "human" };
}

export async function confirm(auto: boolean, question: string, autoAnswer: boolean): Promise<{ yes: boolean; mode: Mode }> {
  if (auto) return { yes: autoAnswer, mode: "auto" };
  if (!interactive()) return { yes: false, mode: "unavailable" };
  const a = await prompt(`\n${question} [y/N] `);
  return { yes: a !== null && /^y(es)?$/i.test(a), mode: "human" };
}

export async function ask(auto: boolean, questions: string[]): Promise<{ answers?: string[]; mode: Mode }> {
  if (!questions.length) return { answers: [], mode: "auto" };
  if (auto) return { answers: questions.map(() => "(no human in the loop: proceed with your stated assumption)"), mode: "auto" };
  if (!interactive()) return { mode: "unavailable" };
  const answers: string[] = [];
  for (const q of questions) {
    const a = await prompt(`\nAgent question: ${q}\n> `);
    if (a === null) return { mode: "unavailable" }; // operator closed the prompt: no answers, do not guess
    answers.push(a);
  }
  return { answers, mode: "human" };
}

// One-key choice with a quit option. auto picks autoKey; no terminal = no answer (callers stop, never guess).
export async function choose(auto: boolean, text: string, options: { key: string; label: string }[], autoKey: string): Promise<{ key?: string; mode: Mode }> {
  if (auto) return { key: autoKey, mode: "auto" };
  if (!interactive()) return { mode: "unavailable" };
  console.log(`\n${text}`);
  for (let tries = 0; tries < 3; tries++) {
    const a = await prompt(`${options.map((o) => `[${o.key}] ${o.label}`).join("   ")}   [q] stop here\n> `);
    if (a === null || /^q(uit)?$/i.test(a)) return { key: "q", mode: "human" };
    const hit = options.find((o) => o.key === a.trim().toLowerCase().slice(0, 1));
    if (hit) return { key: hit.key, mode: "human" };
  }
  return { key: "q", mode: "human" };
}

// One free-text answer (a repo URL, a missing task). No terminal or --auto = no answer: callers stop, never guess.
export async function askLine(auto: boolean, question: string): Promise<{ text?: string; mode: Mode }> {
  if (auto) return { mode: "auto" };
  if (!interactive()) return { mode: "unavailable" };
  const a = await prompt(`\n${question}\n> `);
  return a && a.trim() ? { text: a.trim(), mode: "human" } : { mode: "human" };
}
