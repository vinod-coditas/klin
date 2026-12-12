# Design and decisions

Status: 48-hour build for a judged demo. Judging order: shipped feature with passing tests, company standards and
full build process, autonomy, agent organisation, evals, codebase understanding, cost and time, run/monitor UI.

## Decisions (confirmed with the owner)
- Thin custom layer on OpenCode (V2, installed 2.5.1). Borrow ideas from GSD Core (phase loop), OpenCode Swarm
  (per-task QA gates), SWE-AF (role-to-model map, retry/replan), Ralph loop (own implementation).
- Sandbox: Docker container per task + git worktree. Docker Desktop on Windows is allowed.
- Models: hosted open-weight API (OpenRouter-like, provider/model unknown until event day). Everything model-agnostic
  via `models.json` tiers (cheap / mid / strong); JSON rather than YAML to avoid a dependency. `factory doctor` smoke-tests tool calling on the chosen model.
- Demo targets: a company brownfield repo and a greenfield sample project. Stack not chosen yet.
- Kanban: Backlog.md (MIT, markdown files, local web board, CLI with --json). Backups: Cezar, Nimbalyst.
- PR visual: Floorplan (MIT) if its unattended mode works with any model; fallback is a Mermaid diagram from the diff.
- Review: SonarQube Community Build as a deterministic gate (single-branch only, no PR analysis, so scan the worktree
  and diff issues against a baseline scan). LLM reviewer checks spec match and company standards.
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

## Status (what exists and how it was verified)
Verified against a real model (free OpenCode models, DeepSeek then Nemotron) in the sandbox:
- Fix workflow end to end: baseline, reproduce, hypotheses, one confirmed, minimal patch, regression diff, Sonar gate.
  3 seeded single-file bugs: 3/3 fixed with DeepSeek (about 80s, no Sonar); with Nemotron 2 fixed, the third cut off
  by the provider quota (reported as inconclusive, not a failure).
- SonarQube gate proven with a planted sloppy change (blocked, 4 new issues) and a clean fix (passed).

Feature workflow with a real model (Nemotron, free tier): first run escalated because the planner split one function
into overlapping units whose later tests passed immediately (the red gate correctly refused them); after the planner
prompt was fixed (one unit for a single function, no "existing behaviour unchanged" units) the second run finished
`done`: 1 unit, 15 new tests failed first then passed, no regressions, Sonar checked with 0 new issues, about 3.5 minutes.
One success on a tiny fixture after one failure; the generated code duplicates logic and has a naming slip that only a
review agent would catch (not built yet).

Code review step (feature flow; reviewer read-only on the diff + spec + standards; verdict derived from findings;
blocker/major go back to the coder with tests locked, max `maxCycles` rework rounds, gate reruns after each). Orchestrator
logic verified with scripted agents. Reviewer detection with real models on 3 diffs (the real output, a planted boundary
bug, a planted hardcoded secret + dead code): Nemotron (same model as the coder) caught both planted defects but returned 0
findings on the real diff's duplicated logic; DeepSeek (different model) caught both plus flagged the duplication as
major. Hence the config rule: keep the reviewer (strong tier) on a different model than the coder (mid tier); the
validator warns otherwise. NOT verified: a real reviewer finding driving a real coder rework end to end (free quota ran
out), and the review step in the fix flow (not built). One run per case, three diffs: indicative only.

Router: rules alone 4/18 on an untuned held-out set; rules then a cheap model for unclear tasks 16/18 (the 2 misses are
rule-layer confident errors the model never saw). 18 tasks, one run.

Verified with scripted agents only (orchestrator logic): the PR description with change diagram, `patch.diff` and
`factory apply`, run board data, harness lint, standards loader, codebase profile injection.

Built but not exercised by a real run: run/monitor board (`factory ui`), adapters for OpenCode and Claude Code commands
(file format not confirmed by running them inside those tools), token budget enforcement.

## Honest limits
- Fixtures are small and single-file; one model both proposes and confirms a hypothesis. Results are single runs, not rates.
- Router: rules alone scored 4/18 on an untuned held-out set (30/33 on the set they were tuned on); with the model
  fallback 16/18 (`npm run eval:router -- evals/router/heldout.json --llm`). Small set, single run, free model.
- Egress: agent containers have no direct route out. They sit on a Docker `--internal` network and reach only hosts in
  `egress.json` through an allowlist proxy (HTTPS CONNECT on 443, every decision logged: `docker logs factory-egress`);
  test runs get no network at all. Verified live (allowed host tunnels, other host 403, direct IP unreachable) and with
  a real OpenCode call. The event-day provider host MUST be added to `egress.json`. This limits where code can be sent;
  it does not stop an agent sending code to an allowlisted host, and the proxy does not inspect content.
- Work happens on a copy, not a git worktree.
- A rollback-copy bug (empty copies) existed in earlier commits and was fixed in `8a6306d`.
- Standards in `standards/` are placeholders until the company provides the real ones.
- Free-model quotas limit testing; cost figures are 0 for free models.

## Workflows added after the first design
- new-project: PRD -> architecture (approved) -> acceptance tests first (test/e2e.test.ts, every name starts with "e2e: ", must fail) -> plan (1-6 units) -> the feature unit loop -> final gate (acceptance tests must be green) -> review. Starts from the dependency-free scaffold in templates/node-ts (the sandbox has no package registry). Verified with scripted agents only; no real-model run yet.
- chore: plan (flags "NOT A CHORE:" requests to a human) -> one edit with test files locked -> all baseline tests must still pass -> same final gate and review. Verified with scripted agents only. It cannot add tests; a chore that needs new tests is a feature.

- Review also runs in the fix flow, after the regression gate; every rework reruns tests, Sonar and the regression diff against the recorded baseline. Scripted tests only.
- Backlog: one JSON file per task in backlog/ (title, body, src). The board shows it as the first column; a task leaves the backlog when a run with the same title exists, so run folders stay the only state. CLI: backlog add|list|run. The router picks the workflow; unclear tasks are never guessed.
- Per-agent eval for the reviewer (npm run eval:review): 6 coupon-code cases, 1 clean (must not block) and 5 planted defects (must be blocked as blocker/major). Deterministic scoring; INCONCLUSIVE when the provider is down. Not yet run with a real model.

## Enhancements taken from AI-DLC (https://github.com/awslabs/aidlc-workflows)
Compared against AI-DLC v2.12 (5 phases, 33 stages); we kept our mechanical checks and borrowed what fit a code-delivery build.
- Code knowledge base (factory/codekb.ts): import graph, exports per file, test-to-source map, source no test imports, hot files from git history, entry points. Cached by a hash of the code; injected next to the profile. Tried on this repo (40 files, 0.4 s); not yet on a large codebase. Print with: cli.ts kb <dir>.
- Traceability: pr.md and traceability.json map each requirement to its unit, the tests that failed first, and the files the code step changed. Mapped per unit (tests are not tagged per criterion).
- Practices discovery (factory/practices.ts): measures conventions (indent, quotes, semicolons, import extensions, file naming, exports, console use, async style, test layout). >=90% of files: adopted; 60-90%: asked of the human on the CLI; unanswered or auto mode: not adopted. Stored per repo, shown only to runs on that repo. Run once per brownfield repo: cli.ts practices <dir>.
- Resumable runs: cli.ts resume <runDir>. Checkpoints come from the run audit (spec, approvals, plan, red/green per unit, chore edit); the baseline is saved as baseline.json; earlier token spend counts against the budget. The final gate and review always rerun. Feature, chore and new-project only; a fix run is started again.
- Adaptive depth: a small (size S) feature whose spec lists its criteria skips the planner call.
- Decision log and assumptions: pr.md shows the spec Assumptions and the architecture Decisions.
- Review copies: every artifact shown at an approval gate is kept in reviews/<gate>-NN.md with the decision; the human answers to questions are in the audit.
- Plan units may declare dependsOn, validated to name only earlier units, shown in the approval summary.
- Lessons (factory/lessons.ts): escalations, forbidden-file attempts, review findings and rejected hypotheses from past runs on a repo are stored and shown to later runs (last 10, no model involved).
Not taken: Operations phase, market research, mob rituals, per-unit security and performance design stages (covered by standards plus the reviewer).

## Company stack standards (Potato, Sunset UI)
Given at kickoff as examples of project standards a factory should know and check on its own. Read from the docs while signed in (2026-12-11): Potato is an OAuth 2.0 / OIDC Authorization Code flow with PKCE (S256) at potato.company.org, @company.com accounts only; Sunset UI is @company-ai/sunset-ui from the private registry npm.therixai.com, a sealed library (no className, style, asChild or render), with its own ESLint rules and agent docs in the package.
- Rules AUTH-1..7 and UI-1..10 in standards/stack.md (summarised in our own words; all Potato auth pages and Sunset rules.md read) reach the spec, plan, architecture, code and review steps.
- Machine checks (factory/stack.ts, config standards/stack.json), run inside the review step as major/blocker findings so even an approving model reviewer cannot let them through and the coder is sent back: a change introduces a competing auth library or UI kit or icon set (import or package.json dependency; pre-existing ones are never blamed); a Sunset component gets className, style, asChild or render (except HoverCardTrigger, ContextMenuTrigger and InputGroupButton, which Sunset leaves open); a client secret is exposed through a NEXT_PUBLIC_, VITE_ or REACT_APP_ variable; a Potato authorization request lacks a PKCE code_challenge or a state.
- The two docs sites are private to the company. The standards file is a short summary, not a copy; decide before publishing this repo whether even the summary may be public. The standards block adds about 5,000 characters (about 1,300 tokens) to each coding prompt.
- NOT checked, only prompted: SunsetProvider and the two stylesheets at the app entry, raw colours and arbitrary Tailwind values, controlled prop pairs, X-Potato-Origin, .npmrc contents. The package ships ESLint rules for several of these (sunset/require-provider, no-raw-color, controlled-pair); running them in the gate needs the package installed.
- Private registry and docs: no company host is in the code. `FACTORY_EGRESS_ALLOW` adds hosts, `FACTORY_NPM_TOKEN` (install step only) authenticates the registries named in the project's `.npmrc`, and the UI package is found in the project's own dependencies. Agents read the Sunset rules from the installed package (`agents/`), never from the signed-in docs site (see `factory/AGENTS.md`).

## Decision: copy, not git worktree
Each run works on a plain copy of the target folder, not a git worktree. A worktree needs a git repo, and its .git pointer lives outside the one folder the container mounts, which would force mounting more of the host. A copy works for any folder, keeps the container to one mount, and the verified result still lands as a branch via apply (never committed for you).

## Open items
- Company standards and build process (to be provided).
- Event-day model/provider; demo stack and brownfield repo. Then: rerun the feature fixture, the fix eval and the router eval with the real model.
- Code review agent (quality, security, task match) and per-agent rubric evals; the feature run above shows why.
- Add the event-day provider host to `egress.json`; git worktree per task; harder fixtures (multi-file, flaky, misleading symptoms).
- Codebase scout / design-pattern detection; per-agent rubric evals; real-model runs of the chore and new-project workflows.
- Verify SonarQube Community Build license and language coverage for the demo stack; Floorplan unattended mode.
