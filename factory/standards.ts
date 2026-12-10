import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

// standards/*.md: optional frontmatter `applies: step, step` (default: all steps), then rules written as `- **ID**: text`.
// Rules reach agents through the prompt (deterministic, works in every harness) and are linted for unique IDs.
export interface Rule { id: string; text: string; file: string; applies: string[] | "all" }

const RULE = /^- \*\*([A-Z]+-\d+)\*\*:\s*(.+)$/;

export function loadStandards(root = "."): Rule[] {
  const dir = resolve(root, "standards");
  if (!existsSync(dir)) return [];
  const rules: Rule[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
    const text = readFileSync(resolve(dir, f), "utf8").replace(/\r\n/g, "\n");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    const a = /^applies:\s*(.+)$/m.exec(fm)?.[1];
    const applies = a ? a.split(",").map((s) => s.trim()).filter(Boolean) : "all" as const;
    for (const line of text.split("\n")) { const m = RULE.exec(line.trim()); if (m) rules.push({ id: m[1], text: m[2], file: f, applies }); }
  }
  return rules;
}

export function standardsFor(step: string, root = "."): string {
  const rules = loadStandards(root).filter((r) => r.applies === "all" || r.applies.includes(step));
  if (!rules.length) return "";
  return `\n\nEngineering standards you must follow (cite the ID if you deliberately deviate):\n${rules.map((r) => `- ${r.id}: ${r.text}`).join("\n")}\n`;
}

export function lintStandards(root = "."): string[] {
  const seen = new Map<string, string>();
  const bad: string[] = [];
  for (const r of loadStandards(root)) {
    if (seen.has(r.id)) bad.push(`standards: rule ${r.id} is defined in both ${seen.get(r.id)} and ${r.file}`);
    seen.set(r.id, r.file);
  }
  return bad;
}
