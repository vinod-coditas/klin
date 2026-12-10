---
name: software-factory
description: Run the software factory on a task. Use when asked to fix a bug, build a feature, or check factory runs. It routes the task, runs the matching deterministic workflow in a sandbox, and reports the verified result.
---

# Software factory

The `factory` CLI owns the workflow. Do not improvise steps; call it and report what it returns.

## Commands (run from the repo root)
- Fix a bug: `npm run fix -- <dir containing task.json>`
- Build a feature: `npm run feature -- <dir containing task.json> [--auto]`
- Watch runs: `npm run ui` (board at http://127.0.0.1:4173)
- Check setup: `npm run doctor`

`task.json` is `{ "title": "...", "body": "..." }`.

## Rules
- A fix needs a recorded baseline, a failing test, and one confirmed hypothesis before any patch. The CLI enforces this.
- A feature goes spec, plan, then per unit tests-first (must fail) then code (must pass), then a regression and SonarQube gate.
- Exit code 0 means verified. Anything else: read `result.json` in the run folder under `.factory/runs/` and relay `status` and `reason`. Never claim success without it.
- If the CLI escalates to a human, ask the user the question it reports. Do not guess an answer.
- Agents run only inside the sandbox container. Do not run project code or tests on the host for a factory task.
