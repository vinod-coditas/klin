# Factory features (details)

Loaded when working inside `factory/`. The root `AGENTS.md` stays short and points here.

## Sandbox tools (image `factory-agent:dev`, rebuild: `docker build -t factory-agent:dev sandbox`)
- Node 22, pnpm 10 (corepack, shared cache; the repo's pinned version downloads once through the proxy), Playwright + Chromium, PostgreSQL 17, OpenCode. Repo code only ever runs in here, never on the host, so the host needs just Node, Docker and git.
- `factory-db start <DATABASE_URL> [init.sql]` starts a throwaway PostgreSQL 17 inside the container (localhost only, trust auth, data in /tmp), creates the URL's role and database and runs the init script. Containers cannot reach each other, so a database for tests has to live in the same container.

## Private registries and extra hosts (no company hosts live in the code)
- `FACTORY_EGRESS_ALLOW` (comma/space-separated host names, leading dot = subdomains) adds hosts to `egress.json` for this machine only; the value `*` allows any HTTPS host (port 443; connections are still logged; `doctor` warns), an opt-in for when the allowlist gets in the way. `FACTORY_NPM_TOKEN` is the token for the registries the project's own `.npmrc` names (https only): the install container writes a `~/.npmrc` that refers to `${FACTORY_NPM_TOKEN}`, so it is in no project file, command line or log, and agent containers never get it.
- A docs site behind a browser sign-in cannot be read by agents; if the package ships its docs (for example under `node_modules/<pkg>/agents/`), they are read from there after install.

## Package cache
- Dependencies are not re-downloaded every run: the Docker volume `factory-pkg-cache` (mounted at /cache) holds the npm/pnpm/yarn package stores and the pnpm versions corepack fetched. Only the install step can write it; tests, checks and agents mount it read-only. The first run fills it, later installs reuse it (writing node_modules into the run folder is still the slow part on Windows). Clear it with `docker volume rm factory-pkg-cache`; rebuilding the image does not change an existing volume.

## Free-text requests (`factory run`)
- `factory run "Fix the password reset bug in https://github.com/acme/app, the email is never sent" [--auto] [--push] [--branch=<b>] [--file=<request.txt>]`: finds the repo URL by pattern (never the model), clones or fast-forwards it into `git-repos/`, lets the router pick fix / feature / chore, then runs that workflow with per-unit factory commits. The original text is kept in `run.json` (`task.source`).
- Only hosts in `FACTORY_GIT_HOSTS` (default `github.com`) are cloned, even if a human types the URL. Several repos in the text, no repo, an unsure router, or no task: it asks, and under `--auto` or without a terminal it stops (`needs-human`), never guesses. "Build a new ... app" with no repo is a new project: nothing to clone, never pushed.
- Push needs `--push` (or `FACTORY_AUTO_PUSH=1` for every run; `--no-push` turns it off for one) and still asks before pushing to the branch (`--auto` or `FACTORY_AUTO_PUSH=1` skips the question; the other checks stay). Without it the commits stay in the run; `factory push <runDir>` pushes later.
- No setup needed in the repo: before the baseline the factory installs dependencies if `node_modules` is missing (`npm ci` / `npm install`, or pnpm/yarn through corepack, via the egress proxy to the package registries in `egress.json`), works out the start script and port (Vite, Next, Express, CRA, Angular, Nest... or a `--port`/`PORT=` in the script), and really starts the app in the sandbox. If detection fails or the app does not answer, a read-only scout agent proposes a command, which is verified the same way. Only an app seen answering becomes `task.ui` (browser tests and the "does it start" check). See the `install` and `app-detect` steps in `factory log`.
- Optional `factory.json` at the repo root (`{"ui": {"command", "url"}, "checks": {...}}`) overrides all of that and is never second-guessed.

## Project checks (type check, lint, build, start)
- Besides the tests, every run checks the project itself, in the sandbox: type check, lint, build, and that the app actually starts and answers. Commands come from `task.json` `"checks": {"install"?, "typecheck"?, "lint"?, "build"?, "run"?: {"command","url"}}` (an empty string switches one off) or are detected from `package.json` scripts (`typecheck`, `lint`, `build`; `tsc --noEmit` when the project has tsconfig and a local tsc). `run` falls back to `task.ui`. Nothing is invented.
- They are recorded before the run changes anything. A check that passed must still pass: type check and lint after every unit (a failure goes back to the coder with the output), all of them in the final gate and after fix patches. A check that was already failing is reported, not blamed on the run; a new project has no such excuse.
- `install` (for example `npm ci`) runs once, the only step with network, through the egress proxy: add the package registry host to `egress.json`. Checks run on the repo's own `node_modules`; without `install` they use what is in the copy.

## Browser (UI) tests
- Units that a user sees in a browser are proved by a real headless-Chromium Playwright spec (`playwright test` CLI, inside the sandbox container, no network). The planner marks them `"ui": true`; the spec is `test/ui/<unit>.spec.ts`, written first (must fail), then the code makes it pass, and it joins the regression gate. Locking, retries, review and logs work as for any test.
- `task.json` must say how to start the app: `"ui": {"command": "npm run dev", "url": "http://localhost:5173"}` (localhost only). The Playwright config is generated by the factory, never taken from the repo. A `ui` unit without it stops with a clear reason.
- Failing runs keep screenshots and traces in `<runDir>/ui/<n>/`. The sandbox image has Playwright and Chromium baked in: after pulling, rebuild it with `docker build -t factory-agent:dev sandbox`. `factory doctor` checks it.

## Run records (trace what the factory did)
- Every run folder keeps `audit.jsonl` (orchestrator decisions: gates, retries, commits, pushes, changes) and `agents/<seq>-<phase>/` per agent step: `prompt.md` (what it was told), `events.jsonl` (raw tool calls, text, tokens), `reply.md`, `meta.json` (status ok|failed|violation|provider-error|running, seconds, files changed, violations). `meta.json` is written before the agent starts, so a crashed step shows as "running".
- `factory log <runDir> [--detail]` merges both into one timeline (`--detail` lists each agent's tool calls) and ends with the run's result. Keys and URL credentials are scrubbed from every record.

## Git: clone, commit, push
- `factory clone <https-or-ssh-url> [--into=<dir>]` — clone (or fast-forward) a private repo into `git-repos/<name>`. Credentials: a stored sign-in in your git credential manager (sign in once with a plain `git fetch`; the factory never opens a sign-in dialog) or ssh-agent, or `FACTORY_GIT_TOKEN` (sent only to the repo's host, via the process environment). URLs with embedded credentials are refused; secrets are masked in output.
- `feature|fix|chore|new-project <dir> --commit` — one commit per finished unit (fix: one commit), made by the factory, never you: author and committer `Software Factory <software-factory@factory.invalid>` (override with `FACTORY_GIT_NAME` / `FACTORY_GIT_EMAIL`), unsigned, repo hooks off. `--push` also pushes to `origin` (implies `--commit`); `--branch=<b>` picks the branch (default: the repo's current one).
- Push happens only after a verified run (final gate and review), asks you first (`--auto` skips the question, not the checks), is fast-forward only, never forced, and is refused if `origin` moved. Declined or failed: `factory push <runDir>`.
- The source repo must have no uncommitted changes. The run's `.git` is moved out of the agents' folder (`<runDir>/gitdir`); only the orchestrator talks to the remote. Your source repo is never touched. A new project gets a fresh local repo (`--commit` only).
