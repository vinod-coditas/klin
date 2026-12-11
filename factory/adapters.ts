import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadModels, validate } from "./models.ts";
import { lintStandards } from "./standards.ts";

// Canonical sources: AGENTS.md, .agents/skills/*, workflows/, models.json. Everything under .opencode/ and .claude/ is
// GENERATED from them (never hand-edited) so OpenCode, Claude Code and Codex cannot drift apart. Codex reads AGENTS.md directly.
const COMMANDS = [
  { name: "factory-fix", description: "Fix a bug with the hypothesis-driven factory workflow", run: "npm run fix -- $ARGUMENTS" },
  { name: "factory-feature", description: "Build a feature with the tests-first factory workflow", run: "npm run feature -- $ARGUMENTS" },
];

const commandBody = (c: (typeof COMMANDS)[number]) =>
  `---\ndescription: ${c.description}\n---\nUse the software-factory skill. Run \`${c.run}\` and report the run folder, \`status\` and \`reason\` from its result.json. If it escalates, relay the question to the user; do not guess.\n`;

export const SKILL = ".agents/skills/software-factory/SKILL.md";

export function generated(root = "."): Map<string, string> {
  const out = new Map<string, string>();
  const skill = readFileSync(resolve(root, SKILL), "utf8");
  out.set(".claude/skills/software-factory/SKILL.md", skill); // OpenCode reads .agents/skills natively; Claude Code reads .claude/skills
  for (const c of COMMANDS) for (const dir of [".opencode/commands", ".claude/commands"]) out.set(`${dir}/${c.name}.md`, commandBody(c));
  return out;
}

export function writeAdapters(root = "."): string[] {
  const g = generated(root);
  for (const [p, body] of g) { mkdirSync(dirname(resolve(root, p)), { recursive: true }); writeFileSync(resolve(root, p), body); }
  return [...g.keys()];
}

const norm = (s: string) => s.replace(/\r\n/g, "\n");

// Static checks of the harness itself: rule files, skills, adapters, workflow prompts, model config.
export function lintHarness(root = "."): string[] {
  const bad: string[] = [];
  const agents = resolve(root, "AGENTS.md");
  if (!existsSync(agents)) bad.push("AGENTS.md is missing");
  else if (norm(readFileSync(agents, "utf8")).split("\n").length > 60) bad.push("AGENTS.md is over 60 lines; move detail into nested AGENTS.md or skills");

  const skillsDir = resolve(root, ".agents/skills");
  if (existsSync(skillsDir)) for (const d of readdirSync(skillsDir, { withFileTypes: true }).filter((x) => x.isDirectory())) {
    const f = resolve(skillsDir, d.name, "SKILL.md");
    if (!existsSync(f)) { bad.push(`skill ${d.name}: SKILL.md missing`); continue; }
    const fm = /^---\n([\s\S]*?)\n---/.exec(norm(readFileSync(f, "utf8")))?.[1] ?? "";
    if (new RegExp(`^name:\\s*${d.name}\\s*$`, "m").test(fm) === false) bad.push(`skill ${d.name}: frontmatter name must equal the directory name`);
    if (!/^description:\s*\S/m.test(fm)) bad.push(`skill ${d.name}: description is required`);
  }

  if (existsSync(resolve(root, SKILL))) {
    for (const [p, body] of generated(root)) {
      const f = resolve(root, p);
      if (!existsSync(f)) bad.push(`${p} is missing; run: factory build-adapters`);
      else if (norm(readFileSync(f, "utf8")) !== norm(body)) bad.push(`${p} is out of date (generated file edited by hand?); run: factory build-adapters`);
    }
  } else bad.push(`${SKILL} is missing`);

  for (const [wf, phases] of Object.entries(AGENT_STEPS)) for (const ph of phases) {
    const shared = existsSync(resolve(root, "workflows", "feature", `${ph}.md`)); // same fallback as renderPrompt
    if (!shared && !existsSync(resolve(root, "workflows", wf, `${ph}.md`))) bad.push(`workflows/${wf}/${ph}.md is missing`);
  }

  bad.push(...lintStandards(root));

  try {
    const m = loadModels(resolve(root, "models.json"));
    const v = validate(m);
    bad.push(...v.errors.map((e) => `models.json: ${e}`));
  } catch (e) { bad.push(`models.json: ${(e as Error).message}`); }
  return bad;
}

// Steps that call an agent and therefore need a prompt file.
const AGENT_STEPS: Record<string, string[]> = {
  fix: ["reproduce", "hypothesize", "test-hypotheses", "patch", "review", "review-fix"],
  feature: ["spec", "plan", "unit-test", "unit-code", "review", "review-fix"],
  chore: ["chore-plan", "chore", "review", "review-fix"],
  "new-project": ["spec", "architecture", "e2e-test", "plan", "unit-test", "unit-code", "review", "review-fix"],
};
