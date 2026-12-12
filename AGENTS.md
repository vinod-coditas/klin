# Software Factory

Open-source, configurable software factory for coding agents (OpenCode first; Claude Code and Codex later).
Runs open-weight models. Full design and decisions: `docs/design.md`.

## Layout
- `factory/` — deterministic CLI and orchestrator (Node + TypeScript). All logic lives here, not in prompts or hooks.
- `.agents/skills/` — Agent Skills (`SKILL.md`), tool-neutral.
- `.opencode/` — OpenCode adapter: agents, commands, plugin hooks (thin wrappers that call `factory`).
- `standards/` — engineering standards, one rule per ID. Wired in via `instructions`.
- `workflows/` — fix | feature | new-project | chore state machines.
- `sandbox/` — Docker image and compose (agent container, Sonar).
- `evals/` — fixtures, rubrics, seeded bugs, router set.
- `.factory/` — run state, audit log, token ledger (gitignored).

## Commands
- `npm run doctor [-- --models]` — environment, config and (with `--models`) live model checks. Event day: `docs/event-day.md`.
- `npm test` — unit tests (router, guards, regression diff, models, UI, harness lint). `npm run test:feature` needs Docker.
- `npm run ask -- <repoDir> "question"` — read-only answer on a throwaway copy, with `path:line` evidence; saved as `.factory/runs/ask-*/answer.md`.
- `npm run fix -- <dir>` / `npm run feature -- <dir> [--auto]` / `chore` / `new-project` (via `factory/cli.ts`) — run a workflow on a dir with `task.json`. `npm run eval` scores the fixtures; `npm run eval:review` scores the reviewer agent. Backlog: `backlog/*.json`, `cli.ts backlog add|list|run`. Brownfield: `cli.ts practices|kb <repo>`; `cli.ts resume <runDir>` continues a stopped run.
- `egress.json` — the only hosts agents may reach (HTTPS, via proxy). Add the model provider host here. `npm run test:egress` needs Docker.
- `npm run ui` — run/monitor board. `npm run lint-harness` / `npm run build-adapters` — check / regenerate `.opencode` and `.claude` (generated, never hand-edit).
- `models.json` — the only place model names live (tiers, agent→tier, retry/step limits).

## Human in the loop
- Without `--auto` in a terminal, the spec/PRD, architecture and plan gates prompt: `y` approves, `q` (or Ctrl+C) stops, any other text is feedback and re-runs that step (max 2 revisions; every round is in `audit.jsonl` and `reviews/`). A stopped run continues with `factory resume <runDir>`.
- The router is a safety net for the command you chose: unsure -> asks you (`--auto` proceeds as the command says); it reads another type -> only an interactive `y` overrides it (`--auto` never does). No terminal and no `--auto` -> `needs-human`, never a guess.

## Hard rules
1. Agents run only inside the sandbox container on a git worktree. Never act on the host.
2. A fix needs a recorded baseline and a failing test before any patch, and one confirmed hypothesis before the patch.
3. Stop after N failed retries and ask the human via the CLI prompt. Never guess.
4. Hooks only call `factory`; do not put logic in plugin files.
5. Keep this file short. Put detail in nested `AGENTS.md` files or skills. Rule files must not contradict each other.
