#!/usr/bin/env node
// `factory <command> ...`: runs the CLI from the factory root (it reads workflows/, models.json, egress.json, .factory/ relative to it)
// while path arguments are resolved against the directory the user typed the command in.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [cmd, ...rest] = process.argv.slice(2);
const abs = (p) => (p && !p.startsWith("--") ? resolve(process.cwd(), p) : p);

// Which positional arguments are paths. Free text (ask question, backlog title, eval fixture name, ui port) is left alone.
const PATH_ARGS = { fix: [0], feature: [0], chore: [0], "new-project": [0], ask: [0], practices: [0], kb: [0], profile: [0], baseline: [0],
  "sonar-check": [0], pr: [0], resume: [0], amend: [0], push: [0], log: [0], watch: [0], apply: [0, 1], "eval-router": [0] };
const args = rest.map((a, i) => ((PATH_ARGS[cmd] ?? []).includes(i) ? abs(a) : a.startsWith("--src=") ? `--src=${abs(a.slice(6))}` : a.startsWith("--file=") ? `--file=${abs(a.slice(7))}` : a));

const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", resolve(root, "factory/cli.ts"), ...(cmd ? [cmd] : []), ...args],
  { cwd: root, stdio: "inherit" });
process.exit(r.status ?? 1);
