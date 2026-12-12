# How to run the factory

Follow these steps in order. Commands are for PowerShell on Windows.

## 1. Install

```powershell
git clone <this-repo-url> software-factory
cd software-factory
npm install
```

Node.js 22.15 or newer and Docker must be installed. Start Docker Desktop before the next step.

## 2. Build the sandbox image

```powershell
docker build -t factory-agent:dev sandbox
```

Rebuild it after pulling new changes to `sandbox/`.

## 3. Configure (.env)

Create a file named `.env` in the factory root (it is gitignored; never commit it). The CLI loads it at start, and a variable set in the shell wins over the file.

```
FACTORY_LLM_API_KEY=<model API key>
FACTORY_GIT_TOKEN=<token that can push to the target repo>
FACTORY_REPORT_URL=http://<server-host>:8787
FACTORY_REPORT_TOKEN=<team token for the Factory Floor>
```

- `FACTORY_REPORT_URL` is the base address, with no `/v1/events` on the end.
- `FACTORY_GIT_TOKEN` is needed only if you have no stored git sign-in or ssh-agent. It is sent only to the repo's host.
- Private package registry: set `FACTORY_NPM_TOKEN` (used by the install step only) and add the registry host with `FACTORY_EGRESS_ALLOW=<host>` (or put it in `egress.json`).
- Model name, endpoint and limits are in `models.json`. Hosts agents may reach are in `egress.json`.

## 4. Start the services (optional Sonar)

```powershell
docker compose -f sandbox/compose.yaml -p factory up -d
```

Sonar is optional. If it is down, the gate is skipped and every result says `sonar: skipped`. To skip it on purpose: `$env:FACTORY_SONAR="off"`.

## 5. Check everything

```powershell
npm run doctor -- --models
```

Every line should say `ok`. If a model line says the proxy refused a host, add that host to `egress.json` and run it again.

## 6. Run on a problem

One command takes free text that contains the repository URL:

```powershell
node --experimental-strip-types factory/cli.ts run "Fix the password reset bug in https://github.com/<owner>/<repo>, the email is never sent" --auto --push
```

What happens: the repo is cloned into `git-repos/`, the router picks fix, feature or chore, the workflow runs in the sandbox, the factory makes one commit per finished unit, and with `--push` (or `FACTORY_AUTO_PUSH=1`) a verified run pushes to the repo's branch.

Useful options:

| Option | Meaning |
|---|---|
| `--auto` | skip the approval prompts (spec, architecture, plan); safety checks stay on |
| `--push` | push after a verified run (`--no-push` turns off `FACTORY_AUTO_PUSH` for one run) |
| `--branch=<b>` | push to another branch than the current one |
| `--file=<request.txt>` | read the request text from a file |

Without `--auto`, in a terminal, the gates ask you: `y` approves, any other text is feedback (the step re-runs, at most twice), `q` stops.

## 7. Add a new story while it runs

In a second terminal:

```powershell
node --experimental-strip-types factory/cli.ts amend factory-logs\<runDir> "also add a /version endpoint"
```

The run looks at it between units and before the final gate, plans only the change on top of the work done, and continues. If the run was stopped, `resume` picks it up.

## 8. Stop and continue

```powershell
node --experimental-strip-types factory/cli.ts resume factory-logs\<runDir>
```

A stopped run (quota, crash, `q`) continues from the last finished step. `node --experimental-strip-types factory/cli.ts push <runDir>` pushes a finished run later.

## 9. Monitor and report

- Reporter: with `FACTORY_REPORT_URL` and `FACTORY_REPORT_TOKEN` set, `run` and `resume` start it for you. To run it by hand: `node --experimental-strip-types factory/cli.ts report` (`--dry-run` prints the messages without a server). Its log is `factory-logs/reporter.jsonl`; `202` means the server accepted the message.
- Local board: `npm run ui`, then open http://127.0.0.1:4173.
- Timeline of one run: `node --experimental-strip-types factory/cli.ts log factory-logs\<runDir> --detail`.

## 10. Where the results are

Every run has its own folder `factory-logs/<kind>-<id>/`:

- `result.json`: the outcome (`done`, `fixed`, `needs-human`, `escalated`)
- `audit.jsonl`: every decision (gates, retries, commits, pushes, changes)
- `agents/<seq>-<phase>/`: each agent step with `prompt.md`, `events.jsonl`, `reply.md`, `meta.json`
- `pr.md`, `patch.diff`: description and diff

## If something goes wrong

- `needs-human`: the request was too vague or a decision needs you. Make the text clearer, or run the workflow command directly.
- `escalated`, `model provider error`: quota, key or outage. Fix the provider and use `resume`.
- Nothing happens or an agent hangs: `docker logs factory-egress` shows which hosts the proxy allowed or refused.
- Reporter log shows `ENOTFOUND`: the host in `FACTORY_REPORT_URL` cannot be resolved (check the value and your network).
- Reporter log shows `401`: the team token is wrong.
- The factory runs one agent at a time because the model is shared and slow. Do not run several factory runs in parallel.

## Tests

```powershell
npm test
npm run typecheck
```
