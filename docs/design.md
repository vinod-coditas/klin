# Design and decisions

Status: 48-hour build for a judged demo. Judging order: shipped feature with passing tests, Coditas standards and
full build process, autonomy, agent organisation, evals, codebase understanding, cost and time, run/monitor UI.

## Decisions (confirmed with the owner)
- Thin custom layer on OpenCode (V2, installed 2.5.1). Borrow ideas from GSD Core (phase loop), OpenCode Swarm
  (per-task QA gates), SWE-AF (role-to-model map, retry/replan), Ralph loop (own implementation).
- Sandbox: Docker container per task + git worktree. Docker Desktop on Windows is allowed.
- Models: hosted open-weight API (OpenRouter-like, provider/model unknown until event day). Everything model-agnostic
  via `models.json` tiers (cheap / mid / strong); JSON rather than YAML to avoid a dependency. `factory doctor` smoke-tests tool calling on the chosen model.
- Demo targets: a Coditas brownfield repo and a greenfield sample project. Stack not chosen yet.
- Kanban: Backlog.md (MIT, markdown files, local web board, CLI with --json). Backups: Cezar, Nimbalyst.
- PR visual: Floorplan (MIT) if its unattended mode works with any model; fallback is a Mermaid diagram from the diff.
- Review: SonarQube Community Build as a deterministic gate (single-branch only, no PR analysis, so scan the worktree
  and diff issues against a baseline scan). LLM reviewer checks spec match and Coditas standards.
- HITL: doubts asked via CLI prompt. Gates scale with task size/risk. Stop after N failed retries, then escalate.
- Repo understanding: internal context for agents only (`repo-profile`), low-confidence patterns go to the human.
- Long term: ships as a plugin for OpenCode, Codex and Claude Code (see Portability).

## Task router
Classifier (rules first, LLM only when unclear, ask human if still unsure) maps type + size to a fixed workflow.
- fix: baseline -> reproduce (failing test) -> ranked falsifiable hypotheses -> test hypotheses -> one confirmed
  cause -> minimal patch -> verify -> before/after regression diff -> PR. One patch attempt per hypothesis.
  Flaky tests are detected by running the baseline twice and excluded from the diff.
- feature/module: requirements -> spec -> plan -> units (each with acceptance criteria and a test) -> per-unit loop
  (test first, code, gates, review) -> integration tests -> PR.
- new project/module: requirements -> PRD -> architecture + standards scaffold -> plan -> units -> loop -> e2e -> PR.
- chore: characterization tests first, change, gates, PR.

## Agents (14 merged into 9, plus 4 added)
requirements (1-4), spec (5), planner (6-7), tracker (8, 13; mostly code), coder (9), tester (10), reviewer (11),
pr (12), memory (14; mostly code). Added: codebase-scout, standards-gate, eval-judge, cost-governor (code only).

## Harness (guides + sensors)
- Guides: AGENTS.md (short map, nested files), Agent Skills in `.agents/skills`, agents, commands, `instructions`.
- Sensors: tests, lint, types, Sonar, standards checks, artifact schema checks, regression diff; LLM reviewer/judge.
- Hooks are thin wrappers that call the `factory` CLI. Blocking relies on `permission.evaluate` and policies;
  whether `tool.execute.before` can block is unverified and is tested in the first spike.
- OpenCode has no built-in sandbox (shell runs with host authority; policies do not sandbox plugin code), so the
  container is the real boundary. Layers: policies -> per-agent permissions (default deny) -> container.
- `factory lint-harness` validates skills/agents frontmatter, AGENTS.md size, duplicate/contradictory rules.
- Lessons loop: failure -> proposed lesson -> human approves -> skill/rule/sensor, each rule traceable to its origin.
- Harness changes rerun the evals.

## Portability (OpenCode, Codex, Claude Code)
- Canonical, tool-neutral sources: AGENTS.md, Agent Skills (`.agents/skills`), `factory` CLI, workflows, standards.
- Per-harness adapters are generated from the canonical agent/command definitions (`factory build-adapters`), never
  hand-edited: `.opencode/` now; `.claude/` (agents, hooks, plugin.json) and Codex config later.
- Hook adapters normalise each harness's event JSON and call `factory hook <event>`.
- Orchestrator talks to a harness through one small driver interface; only the OpenCode driver is built for the demo.

## Evals
Gates (deterministic), per-agent rubric evals on recorded fixtures (judge on a different model), end-to-end seeded
tasks (planted bugs, known-answer PRDs), router eval. Metrics per run: tokens, dollars, time, cycles, regressions.

## Spike 1 results (OpenCode 2.5.1, Windows host, free model, `--auto`)
- A local plugin at `.opencode/plugins/<id>/index.ts` using `Plugin.define` from `@opencode/plugin` loads with no install.
- `ctx.permission.hook("evaluate")` can set `effect = "deny"` plus `message`: the shell command never ran and the
  agent saw the message. It fires even under `--auto`. Input: `{action, resources[], effect}`.
- `ctx.tool.hook("execute.before")` receives `{tool, input, agent, sessionID, messageID, id}` and CAN block by
  throwing: the agent saw the thrown message. It runs before `permission.evaluate`.
- `ctx.tool.hook("execute.after")` receives `status` ("completed" | "error").
- Same spike inside the sandbox image (`factory-agent:dev`, built from `sandbox/Dockerfile`, OpenCode pinned 2.5.1)
  with `--cap-drop ALL --security-opt no-new-privileges --memory 2g --pids-limit 256` and only the task dir mounted:
  hooks load and block identically; the free model was reachable from the container.
- Not yet tested: policies, `shell.create.before`, session hooks, egress allowlist (Docker cannot filter by domain
  natively; plan is an allowlist proxy on an internal network), Codex/Claude adapters.

## Open items
- Coditas standards and build process (to be provided).
- Event-day model/provider; demo stack and brownfield repo.
- Docker Desktop daemon was not running at doctor time; start it before the sandbox work.
- Verify SonarQube Community Build license, language coverage, Docker memory needs.
- Verify Floorplan unattended mode.
