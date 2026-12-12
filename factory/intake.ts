import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { askLine, choose } from "./human.ts";
import { route } from "./router.ts";
import type { Task, TaskType } from "./router.ts";
import { validUi } from "./uitest.ts";
import { validChecks } from "./checks.ts";
import { validateRemote } from "./gitops.ts";

// Free-text intake: "Fix the password-reset bug in https://github.com/acme/app, the email is never sent" -> repo + task -> the right workflow.
// The repo is found with a pattern and checked against an allowed-hosts list; the model never decides what gets cloned or pushed.
const MAX_TEXT = 20_000;
const HOSTING = new Set(["github.com", "gitlab.com", "bitbucket.org"]); // org/repo is the first two path segments here; deeper links (issues, trees) are trimmed

export const allowedHosts = (): string[] => (process.env.FACTORY_GIT_HOSTS || "github.com").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
export const hostOf = (repo: string): string => (repo.startsWith("https://") ? new URL(repo).hostname : /^(?:ssh:\/\/)?git@([^:/]+)/.exec(repo)?.[1] ?? "").toLowerCase();
const hostAllowed = (repo: string, hosts: string[]): boolean => hosts.some((h) => hostOf(repo) === h || (h.startsWith(".") && hostOf(repo).endsWith(h)));

export interface Intake { repo?: string; repos: string[]; blocked: string[]; title: string; body: string }

// https and ssh repo-looking URLs in the text, normalised (trailing punctuation, .git and /issues/12 trimmed). Other links stay in the text.
// A link counts as a repository only with a signal: a well-known git host, an allowed host, a ".git" ending, or a git-style host name. A docs or ticket
// link (https://docs.example.com/guide/start) stays in the text.
const repoLike = (host: string, path: string, hosts: string[]): boolean =>
  HOSTING.has(host) || hosts.some((h) => host === h || (h.startsWith(".") && host.endsWith(h))) || /\.git$/.test(path) || /^(git|gitlab|github|bitbucket|code|scm)[.-]/.test(host);
export function findRepos(text: string, hosts = allowedHosts()): { raw: string; repo: string }[] {
  const out: { raw: string; repo: string }[] = [];
  const add = (raw: string, repo: string | undefined) => { if (repo && !validateRemote(repo)) out.push({ raw, repo }); };
  for (const m of text.matchAll(/https:\/\/[^\s<>"'`)\]]+/g)) {
    const raw = m[0].replace(/[.,;:!?]+$/, "");
    try {
      const u = new URL(raw); if (u.username || u.password) continue;
      const seg = u.pathname.split("/").filter(Boolean);
      if (seg.length < 2 || !repoLike(u.hostname.toLowerCase(), u.pathname, hosts)) continue;
      const path = (HOSTING.has(u.hostname.toLowerCase()) ? seg.slice(0, 2) : seg).join("/").replace(/\.git$/, "");
      add(raw, `https://${u.hostname.toLowerCase()}${u.port ? ":" + u.port : ""}/${path}`);
    } catch { /* not a URL */ }
  }
  for (const m of text.matchAll(/git@[\w.-]+:[\w./~-]+/g)) { const raw = m[0].replace(/[.,;:!?]+$/, ""); add(raw, raw); }
  return out;
}

export function parseIntake(text: string, hosts = allowedHosts()): Intake {
  const found = findRepos(text, hosts);
  let clean = text;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const f of found) clean = clean.replace(new RegExp(`(?:\\b(?:in|on|at|for|of|from|to|into|repo|repository)\\s+)?${esc(f.raw)}`, "gi"), " "); // "bug in <url>, ..." -> "bug, ..."
  clean = clean.replace(/\s+([,.;:])/g, "$1").replace(/[ \t]+/g, " ").replace(/^[\s,;:—-]+|[\s,;:—-]+$/g, "").trim();
  const first = clean.split(/(?<=[.!?])\s|\n/)[0]?.trim() ?? "";
  const repos = [...new Set(found.map((f) => f.repo))];
  const ok = repos.filter((r) => hostAllowed(r, hosts));
  return { repo: ok.length === 1 ? ok[0] : undefined, repos: ok, blocked: repos.filter((r) => !hostAllowed(r, hosts)), title: first.slice(0, 100), body: clean };
}

// Optional factory.json at the repo root: how to start the app and which checks to run, set once per repo instead of in every request.
export function repoConfig(dir: string): { ui?: Task["ui"]; checks?: Task["checks"]; error?: string } {
  const f = resolve(dir, "factory.json");
  if (!existsSync(f)) return {};
  try {
    const j = JSON.parse(readFileSync(f, "utf8").replace(/^﻿/, "")) as { ui?: unknown; checks?: unknown };
    if (j.ui !== undefined && !validUi(j.ui)) return { error: 'factory.json "ui" must be {"command": "...", "url": "http://localhost:<port>"}' };
    if (j.checks !== undefined && !validChecks(j.checks)) return { error: 'factory.json "checks" is not valid (see factory/AGENTS.md)' };
    return { ui: j.ui as Task["ui"], checks: j.checks as Task["checks"] };
  } catch (e) { return { error: `factory.json is not valid JSON: ${(e as Error).message}` }; }
}

// "Build a new todo app" with no repository mentioned: the router alone files this as a feature.
export const looksNew = (text: string): boolean => /\bnew (?:[\w-]+ ){0,3}(?:project|app|application|service|website|site|api)\b|\bfrom scratch\b|\bgreenfield\b/i.test(text);

export interface FlowOpts { src: string; task: Task; auto: boolean; git: { commit: boolean; push: boolean; branch?: string } }
export interface FlowResult { status: string; reason?: string; runDir: string; workDir?: string }
export interface Deps {
  clone: (url: string) => { dir: string; action: string };
  flows: Record<TaskType, (o: FlowOpts) => Promise<FlowResult>>;
}
export interface Outcome { status: string; reason?: string; kind?: TaskType; repo?: string; dir?: string; runDir?: string; workDir?: string }
const stop = (reason: string, extra: Partial<Outcome> = {}): Outcome => ({ status: "needs-human", reason, ...extra });
const DONE = (s: string) => s === "done" || s === "fixed";
export const isDone = (o: Outcome): boolean => DONE(o.status);

export async function runRequest(text: string, o: { auto: boolean; push: boolean; explicitPush?: boolean; branch?: string }, d: Deps): Promise<Outcome> {
  text = text.trim();
  if (!text) return stop("no problem statement given");
  if (text.length > MAX_TEXT) return stop(`the request is too long (${text.length} characters, limit ${MAX_TEXT}); put the details in the repo and keep the request short`);
  const it = parseIntake(text);
  let { title, body } = it;
  if (!title) {
    const a = await askLine(o.auto, `Which repo is ${it.repo ?? "this"} about, and what should be done there? (describe the task)`);
    if (!a.text) return stop("the request names no task, and there is no one to ask (describe what to do, not just the repo)");
    title = a.text.slice(0, 100); body = a.text;
  }
  // What kind of work is it? The router decides when it is sure; otherwise a human picks. --auto never guesses.
  const rt = route({ title, body });
  let kind: TaskType;
  if (!it.repos.length && !it.blocked.length && looksNew(text)) kind = "new-project";
  else if (rt.type !== "unknown" && !rt.needsHuman) kind = rt.type;
  else {
    if (o.auto) return stop(`could not tell what kind of task this is (${rt.reasons.join(", ") || "no signal"}); say "fix", "add" or "chore" more clearly, or run without --auto to choose`);
    const c = await choose(false, `What kind of task is this? (router: ${rt.type}; ${rt.reasons.join(", ") || "no signal"})`,
      [{ key: "f", label: "fix a bug" }, { key: "e", label: "feature" }, { key: "c", label: "chore" }, { key: "n", label: "new project" }], "f");
    if (c.mode === "unavailable") return stop("could not tell what kind of task this is and there is no terminal to ask");
    kind = ({ f: "fix", e: "feature", c: "chore", n: "new-project" } as Record<string, TaskType>)[c.key ?? ""] ?? "" as TaskType;
    if (!kind) return stop("stopped by the operator");
  }
  const task: Task = { title, body, source: { text } };
  if (kind === "new-project") { // nothing to clone; a new project is committed locally (it has no remote to push to)
    if (o.explicitPush ?? o.push) return stop("a new project has no remote to push to: run without --push, then push the project folder yourself", { kind });
    const r = await d.flows[kind]({ src: "", task, auto: o.auto, git: { commit: true, push: false, branch: o.branch } });
    return { ...r, kind };
  }
  // Which repo? One allowed URL in the text, or the operator picks / types one. Never a guess, never a host that is not allowed.
  let repo = it.repo;
  if (!repo && it.repos.length > 1) {
    const opts = it.repos.slice(0, 9).map((r, i) => ({ key: String(i + 1), label: r }));
    const c = await choose(false, "The request mentions several repositories. Which one?", opts, "1");
    if (c.mode === "unavailable") return stop(`the request names several repositories (${it.repos.join(", ")}) and there is no terminal to ask`);
    repo = opts.find((x) => x.key === c.key)?.label;
    if (!repo) return stop("stopped by the operator");
  }
  if (!repo && it.blocked.length) return stop(`repository host not allowed: ${[...new Set(it.blocked.map(hostOf))].join(", ")} (allowed: ${allowedHosts().join(", ")}; change with FACTORY_GIT_HOSTS)`);
  if (!repo) {
    const a = await askLine(o.auto, "Which repository (https://host/org/repo or git@host:org/repo)? Type 'new' to start a new project instead.");
    if (!a.text) return stop("the request names no repository, and there is no one to ask (include the repo URL, or say it is a new project)");
    if (/^new$/i.test(a.text)) {
      if (o.explicitPush ?? o.push) return stop("a new project has no remote to push to: run without --push", { kind: "new-project" });
      const r = await d.flows["new-project"]({ src: "", task: { ...task, source: { text } }, auto: o.auto, git: { commit: true, push: false, branch: o.branch } });
      return { ...r, kind: "new-project" };
    }
    const found = parseIntake(a.text);
    if (found.repo) repo = found.repo;
    else return stop(found.blocked.length ? `repository host not allowed: ${hostOf(found.blocked[0])} (allowed: ${allowedHosts().join(", ")}; change with FACTORY_GIT_HOSTS)` : "that is not a usable repository URL (https://host/org/repo or git@host:org/repo)");
  }
  let dir: string;
  try { dir = d.clone(repo).dir; } catch (e) { return stop(`could not get the repository: ${(e as Error).message}`, { kind, repo }); }
  const cfg = repoConfig(dir);
  if (cfg.error) return stop(cfg.error, { kind, repo, dir });
  if (cfg.ui) task.ui = cfg.ui;
  if (cfg.checks) task.checks = cfg.checks;
  task.source = { text, repo };
  const r = await d.flows[kind]({ src: dir, task, auto: o.auto, git: { commit: true, push: o.push, branch: o.branch } });
  return { ...r, kind, repo, dir };
}
