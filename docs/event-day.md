# Event-day runbook

Do these in order. Each step says what "good" looks like.

1. **Start the services** (Docker Desktop first).
   `docker compose -f sandbox/compose.yaml -p factory up -d` and wait until `http://127.0.0.1:9000/api/system/status` says `UP`
   (about 20 s on a warm start, a few minutes cold). Sonar is optional: if it is down the gate is skipped and every result says `sonar: skipped`.
2. **Set the provider key** in the shell that runs the factory: `$env:OPENROUTER_API_KEY = "..."` (or `OPENAI_API_KEY`).
   It is passed into containers by name; never put it in a file. Another variable name: add it to `PASSTHROUGH_ENV` in `factory/sandbox.ts`.
3. **Set the models** in `models.json` (the only place model names live). Three tiers: `cheap`, `mid`, `strong`.
   Keep the reviewer (`strong`) on a different model than the coder (`mid`): a same-model reviewer missed a duplication a different model caught.
4. **Allow the provider host** in `egress.json` (`"allow": ["api.provider.com"]`). Agents can reach nothing else. The proxy restarts itself when the file changes.
5. **Check everything**: `npm run doctor -- --models`. Every line `ok`. If a model line says the proxy refused a host, add that host to `egress.json` and rerun.
6. **Standards**: replace `standards/engineering.md` with the MockCompany rules (`- **ID**: rule`, one per line; `applies:` frontmatter scopes them). `npm run lint-harness` must say `harness ok`.
6b. **Brownfield repo**: once per repo, `node --experimental-strip-types factory/cli.ts practices <repoDir>` (it asks about doubtful conventions; `--auto` adopts only the clear ones). `... kb <repoDir>` prints the code map the agents will see.
7. **Smoke run**: `npm run fix -- evals/fixtures/seeded-bug-1` should end `fixed`; `npm run feature -- evals/features/feature-1 --auto` should end `done`.
8. **Monitor**: `npm run ui` and open http://127.0.0.1:4173.
9. **Run on the real task**: put `task.json` (`{"title": "...", "body": "..."}`) in the repo directory, then `npm run fix -- <dir>` or `npm run feature -- <dir>` (add `--auto` to skip approval prompts; without it the CLI asks).
   Results are in `.factory/runs/<id>/`: `result.json`, `audit.jsonl`, `pr.md` (description with change diagram), `patch.diff`.
10. **Land a verified change** in a real git repo: `node --experimental-strip-types factory/cli.ts apply .factory/runs/<id> <repoDir>`. It creates a branch and applies the patch; you review and commit.

## If something goes wrong
- A feature, chore or new-project run stopped (quota, outage, crash): `node --experimental-strip-types factory/cli.ts resume .factory/runs/<id>` continues from the last finished step.
- `status: escalated, reason: model provider error ...`: quota, key or outage. Not a code problem; fix the provider and rerun.
- `could not write failing tests` / `no verified fix`: the workflow refused to proceed without evidence. Read `audit.jsonl`.
- Router says `needs-human`: the task text is too vague. Give a clearer title/body or run the workflow command directly.
- Nothing happens / agents hang: `docker logs factory-egress` shows what the proxy allowed or refused.
- Tests and evals: `npm test` (fast), `npm run test:feature`, `npm run test:egress` (need Docker), `npm run eval`, `npm run eval:router`.

## Known gaps (be honest in the demo)
See "Honest limits" in `docs/design.md`.
