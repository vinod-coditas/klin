# Software Factory

An open-source, configurable software factory for coding agents. You give it a problem and a repository; it routes
the task, builds it test-first in a sandbox, checks the result, commits and (optionally) pushes, and reports its
status to a monitoring server. It runs on open-weight models through an OpenAI-compatible API.

All logic is in a deterministic TypeScript orchestrator (`factory/`), not in prompts or hooks. Agents only do the
steps they are given, inside a Docker container with no network except an allowlist.

## What it does

```
free text + repo URL
   -> clone -> route (fix | feature | chore | new project)
   -> understand (baseline, spec) -> plan (units) -> test first -> build
   -> verify (type check, lint, build, regression, Sonar) -> review
   -> factory commits (one per unit) -> push to main
```

- **fix**: baseline, failing test, ranked hypotheses, one confirmed cause, minimal patch, before/after regression diff.
- **feature**: spec, architecture, plan, then per unit: test first, code, gates, review.
- **chore**: characterization tests first, then the change.
- **new project**: PRD, architecture, acceptance tests, units, final gate.
- **Change requests while running**: `factory amend <runDir> "change"` queues a new story; the run picks it up between units.
- **Human in the loop**: spec, architecture and plan gates ask in the terminal (`y` approves, text is feedback, `q` stops). `--auto` skips them.
- **Reporting**: `factory report` posts progress to the Factory Floor server (see [Reporting](#reporting)).

Design and decisions: [docs/design.md](docs/design.md). Developer details: [AGENTS.md](AGENTS.md) and [factory/AGENTS.md](factory/AGENTS.md).

## Requirements

- Node.js 22.15 or newer
- Docker (Docker Desktop on Windows); agents run only in containers
- Git, and access to the repository you want to change
- A key for the model API (`FACTORY_LLM_API_KEY`)

## Quick start

See [INSTRUCTION.md](INSTRUCTION.md) for the full steps. In short:

```powershell
npm install
docker build -t factory-agent:dev sandbox
copy .env.example .env        # then fill in the values
npm run doctor -- --models
node --experimental-strip-types factory/cli.ts run "Add a /health endpoint to https://github.com/<owner>/<repo>" --auto --push
```

## Layout

| Path | Purpose |
|---|---|
| `factory/` | CLI and orchestrator (Node + TypeScript) |
| `workflows/` | fix, feature, chore, new-project state machines |
| `standards/` | engineering rules, one rule per ID |
| `sandbox/` | Docker image and compose (agent container, egress proxy, Sonar) |
| `models.json` | the only place model names live (tiers, agent to tier, limits) |
| `egress.json` | the only hosts agents may reach |
| `evals/` | fixtures, rubrics, seeded bugs |
| `factory-logs/` | every run and its logs (prompts, tool calls, decisions) |

## Reporting

With `FACTORY_REPORT_URL` and `FACTORY_REPORT_TOKEN` set, `factory run` starts a small reporter that sends the stage list
once, a heartbeat every 60 seconds, and `done` when the whole job is finished. Stages are common to all workflows:
`understand, plan, test-first, build, verify, review, ship`. Every message and answer is kept in `factory-logs/reporter.jsonl`.

## Tests

```powershell
npm test                 # fast unit tests
npm run typecheck
npm run test:feature     # needs Docker
npm run eval             # scores the fixtures
```

## Known limits

Honest limits are listed in [docs/design.md](docs/design.md) under "Honest limits". Model speed is the main bound: the factory runs one agent at a time.

