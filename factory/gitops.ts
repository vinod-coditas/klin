import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { approve } from "./human.ts";
import { audit } from "./runtime.ts";
import type { BaseCtx } from "./runtime.ts";

// Clone, commit and push, done by the orchestrator only. Agents never see credentials or the remote: they cannot push (the guard denies it and
// the sandbox has no route to the remote), and the repo's .git lives OUTSIDE the folder mounted into their container, so they cannot edit its
// config, hooks or remotes either.
export class GitError extends Error {}
export interface GitOpts { commit?: boolean; push?: boolean; branch?: string }
export interface Repo { gitDir: string; work: string; runDir: string; branch: string }
export interface Shipped { commits: string[]; pushed?: { branch: string; sha: string; commits: number } }

export const identity = (): { name: string; email: string } => ({
  name: process.env.FACTORY_GIT_NAME || "Software Factory",
  email: process.env.FACTORY_GIT_EMAIL || "software-factory@factory.invalid", // .invalid is reserved: it can never match a real account
});

// Secrets never reach a log or an error: credentials in URLs and the token itself are masked.
export function redact(s: string): string {
  let out = s.replace(/(\/\/)[^/@\s:]+(?::[^/@\s]*)?@/g, "$1***@");
  const t = process.env.FACTORY_GIT_TOKEN;
  if (t) for (const v of [t, Buffer.from(`x-access-token:${t}`).toString("base64")]) out = out.split(v).join("***");
  return out;
}

// Only https and ssh remotes; no embedded credentials (they would be written into .git/config); no option or transport injection (-x, ext::).
export function validateRemote(url: string, allowLocal = false): string | undefined {
  if (!url || /\s/.test(url) || url.startsWith("-")) return "not a valid repository URL";
  if (/^https:\/\/[^/\s]*@/.test(url)) return "the URL contains credentials; remove them and use a git credential helper or FACTORY_GIT_TOKEN";
  if (/^https:\/\/[^/@\s]+\/\S+$/.test(url) || /^(ssh:\/\/)?git@[\w.-]+[:/][\w./~-]+$/.test(url)) return undefined;
  if (allowLocal && /^[\w./\\:~-]+$/.test(url)) return undefined; // tests only: a local bare repo
  return "only https://host/org/repo and git@host:org/repo (ssh) URLs are accepted";
}

const AUTH_HINT = /Authentication failed|could not read Username|Permission denied|Repository not found|terminal prompts disabled|Invalid username or token|403|401/i;
// Says WHICH credential was used, because that is what the person has to fix. The token's value is never shown.
export function authHint(err: string, remote?: string): string {
  if (!AUTH_HINT.test(err)) return "";
  if (remote && !remote.startsWith("https://")) return " (ssh: check that your key is loaded in ssh-agent and that its account has access to this repository)";
  if (process.env.FACTORY_GIT_TOKEN) {
    return " (FACTORY_GIT_TOKEN is set, so ONLY that token was sent: it must belong to an account that can access this repository; a fine-grained token needs this repository selected with Contents: Read and write. Remove the variable to use your stored git sign-in instead)";
  }
  return " (FACTORY_GIT_TOKEN is not set, so the stored git credential for this host was used: it may belong to an account without access to this repository. Sign in with the right account, or set FACTORY_GIT_TOKEN)";
}
const hint = authHint;

// The token (if any) is sent only to the remote's own host, and through the child's environment, never on a command line.
function env(remote?: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // GCM_INTERACTIVE=never: the credential manager may use a stored sign-in but never opens a dialog mid-run (sign in once with a plain `git fetch`).
  const e: NodeJS.ProcessEnv = { GCM_INTERACTIVE: "never", ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
  if (!e.GIT_SSH_COMMAND) e.GIT_SSH_COMMAND = "ssh -o BatchMode=yes"; // never hang on a passphrase prompt
  const host = remote && /^(https:\/\/[^/]+)\//.exec(remote)?.[1];
  if (host && process.env.FACTORY_GIT_TOKEN) {
    e.GIT_CONFIG_COUNT = "1";
    e.GIT_CONFIG_KEY_0 = `http.${host}/.extraheader`;
    e.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${process.env.FACTORY_GIT_TOKEN}`).toString("base64")}`;
  }
  return e;
}

interface Out { code: number; out: string; err: string }
function run(args: string[], o: { cwd?: string; remote?: string; env?: Record<string, string> } = {}): Out {
  // A credential manager can sit on a sign-in dialog forever (GitHub also asks for credentials when a repo does not exist): network calls get a deadline.
  const ms = o.remote ? Number(process.env.FACTORY_GIT_TIMEOUT_MS) || 120_000 : undefined;
  const r = spawnSync("git", args, { cwd: o.cwd, encoding: "utf8", env: env(o.remote, o.env), maxBuffer: 64 * 1024 * 1024, timeout: ms, killSignal: "SIGKILL" });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return { code: 1, out: "", err: `timed out after ${(ms ?? 0) / 1000}s waiting for the remote (Authentication failed? a sign-in dialog may be open)` };
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: redact((r.stderr ?? "").trim()) };
}
const last = (s: string) => s.split("\n").filter(Boolean).slice(-3).join(" ");
const must = (r: Out, what: string, remote?: string): string => { if (r.code) throw new GitError(`${what}: ${last(r.err)}${hint(r.err, remote)}`.trim()); return r.out; };

// Commands against the run's repo: git dir outside the work copy, hooks off (repo hooks would run unreviewed code on the host), never signed.
const noHooks = (repo: Pick<Repo, "runDir">) => resolve(repo.runDir, "no-hooks");
function G(repo: Repo, args: string[], o: { remote?: string; env?: Record<string, string> } = {}): Out {
  return run(["--git-dir", repo.gitDir, "--work-tree", repo.work, "-c", `core.hooksPath=${noHooks(repo)}`, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], o);
}

export function cloneRepo(url: string, destRoot = "git-repos", o: { allowLocal?: boolean } = {}): { dir: string; action: "cloned" | "updated" } {
  const bad = validateRemote(url, o.allowLocal);
  if (bad) throw new GitError(bad);
  const name = basename(url.replace(/\/+$/, "").replace(/\.git$/, "").replace(/:/g, "/")).replace(/[^\w.-]/g, "_") || "repo";
  const dir = resolve(destRoot, name);
  if (existsSync(resolve(dir, ".git"))) {
    const cur = run(["remote", "get-url", "origin"], { cwd: dir }).out;
    if (cur !== url) throw new GitError(`${dir} already holds a clone of ${redact(cur) || "something else"}; pick another folder or remove it`);
    must(run(["pull", "--ff-only"], { cwd: dir, remote: url }), `could not update ${dir}`, url);
    return { dir, action: "updated" };
  }
  if (existsSync(dir) && readdirSync(dir).length) throw new GitError(`${dir} exists and is not a git clone`);
  mkdirSync(destRoot, { recursive: true });
  const args = [...(o.allowLocal ? ["-c", "protocol.file.allow=always"] : []), "clone", "--", url, dir];
  try { must(run(args, { remote: url, env: o.allowLocal ? {} : { GIT_ALLOW_PROTOCOL: "https:ssh" } }), "clone failed", url); }
  catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; } // never leave a half clone that a later call would mistake for a real one
  return { dir, action: "cloned" };
}

const EXCLUDES = [".factory/", ".opencode/", "node_modules/", "/task.json"]; // harness, scratch and the task file are never committed

// Gets the run's repo ready: moves .git out of the mounted work copy, refuses a source with uncommitted changes (they would be committed as
// the factory's), and lands on the target branch. A new project (allowInit) gets a fresh repo with a scaffold commit.
export function prepareRepo(work: string, runDir: string, o: { resuming: boolean; branch?: string; allowInit?: boolean }): Repo {
  const gitDir = resolve(runDir, "gitdir");
  const repo: Repo = { gitDir, work, runDir, branch: "" };
  mkdirSync(noHooks(repo), { recursive: true });
  let fresh = false;
  if (!existsSync(gitDir)) {
    const inWork = resolve(work, ".git");
    if (existsSync(inWork)) {
      if (!statSync(inWork).isDirectory()) throw new GitError("the source is a git worktree or submodule (.git is a file): use a normal clone");
      renameSync(inWork, gitDir); // out of the folder agents can write to
    } else if (o.allowInit) {
      must(run(["init", "--bare", "-q", "-b", "main", gitDir]), "git init");
      must(G(repo, ["config", "core.bare", "false"]), "git config");
      fresh = true;
    } else throw new GitError("the source is not a git repository");
  }
  const exFile = resolve(gitDir, "info", "exclude");
  mkdirSync(resolve(gitDir, "info"), { recursive: true });
  const have = existsSync(exFile) ? readFileSync(exFile, "utf8") : "";
  const add = EXCLUDES.filter((l) => !have.split(/\r?\n/).includes(l));
  if (add.length) appendFileSync(exFile, `${have && !have.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
  if (fresh) { commitAll(repo, "factory: scaffold"); }
  else if (!o.resuming && G(repo, ["status", "--porcelain"]).out) throw new GitError("the source repository has uncommitted changes; commit or stash them first (the factory must not commit them as its own)");
  const cur = G(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).out;
  if (o.branch && o.branch !== cur) must(G(repo, ["checkout", o.branch]), `cannot switch to branch ${o.branch}`);
  repo.branch = o.branch ?? cur;
  if (!repo.branch || repo.branch === "HEAD") throw new GitError("the source is on a detached HEAD: pass --branch=<name>");
  return repo;
}

// One commit of everything the run changed since the last one, as the factory (author and committer), unsigned. undefined = nothing to commit.
export function commitAll(repo: Repo, message: string): string | undefined {
  must(G(repo, ["add", "-A"]), "git add");
  if (G(repo, ["diff", "--cached", "--quiet"]).code === 0) return undefined;
  const id = identity();
  const who = { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email };
  must(G(repo, ["-c", `user.name=${id.name}`, "-c", `user.email=${id.email}`, "commit", "-q", "-m", message], { env: who }), "git commit");
  return must(G(repo, ["rev-parse", "--short", "HEAD"]), "git rev-parse");
}

// FACTORY_AUTO_PUSH=1: a verified run pushes by itself, with no question (the other safety rules stay). `--no-push` on the command line switches it off for one run.
export const autoPushOn = (): boolean => /^(1|true|yes|on)$/i.test(process.env.FACTORY_AUTO_PUSH ?? "") && !process.argv.includes("--no-push");

// Fast-forward only, never forced, and only after a human approved exactly what will be pushed (--auto skips the question, not the checks).
export async function pushWithApproval(repo: Repo, auto: boolean): Promise<{ pushed?: Shipped["pushed"]; stop?: string }> {
  const remote = G(repo, ["remote", "get-url", "origin"]).out;
  if (!remote) return { stop: "the source repository has no 'origin' remote to push to" };
  const b = repo.branch;
  const f = G(repo, ["fetch", "origin", b], { remote });
  const missing = /couldn't find remote ref/.test(f.err);
  if (f.code && !missing) return { stop: `cannot reach origin: ${last(f.err)}${hint(f.err, remote)}` };
  const known = !missing && G(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${b}`]).code === 0;
  if (known && G(repo, ["merge-base", "--is-ancestor", `origin/${b}`, "HEAD"]).code !== 0) {
    return { stop: `origin/${b} has commits this run does not include, so nothing was pushed (no force push). Update the source repo (git pull) and rerun, or merge by hand` };
  }
  const log = G(repo, ["log", "--format=%h %s (%an)", known ? `origin/${b}..HEAD` : "HEAD"]).out;
  if (!log) return {}; // nothing new
  const stat = G(repo, ["diff", "--stat", known ? `origin/${b}` : "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "HEAD"]).out;
  const g = await approve(auto || autoPushOn(), "push", `Push to ${redact(remote)}, branch ${b}\n\n${log}\n\n${stat}`);
  if (!g.approved) {
    return { stop: g.mode === "unavailable" ? "pushing needs approval and no human is available (use --auto with --push to push unattended)"
      : g.quit ? "push stopped by the operator; push later with `factory push <runDir>`" : `push declined: ${g.feedback}` };
  }
  const p = G(repo, ["push", "origin", `HEAD:refs/heads/${b}`], { remote });
  if (p.code) return { stop: `push failed: ${last(p.err)}${hint(p.err, remote)}` };
  return { pushed: { branch: b, sha: must(G(repo, ["rev-parse", "--short", "HEAD"]), "git rev-parse"), commits: log.split("\n").length } };
}

// End of a verified run: commit what is left (review rework), then push when asked.
export async function shipRun(c: BaseCtx, repo: Repo, o: GitOpts, auto: boolean, message: string, commits: string[]): Promise<Shipped & { stop?: string }> {
  try {
    const sha = commitAll(repo, message);
    if (sha) { commits.push(sha); audit(c, { step: "commit", sha, message: message.split("\n")[0] }); }
    if (!o.push) return { commits: [...commits] };
    const r = await pushWithApproval(repo, auto);
    audit(c, { step: "push", branch: repo.branch, pushed: r.pushed, stop: r.stop });
    return { commits: [...commits], pushed: r.pushed, stop: r.stop };
  } catch (e) {
    if (e instanceof GitError) return { commits: [...commits], stop: e.message };
    throw e;
  }
}

// `factory push <runDir>`: push a finished run later (made with --commit, or its push was declined or failed).
export async function pushRun(runDir: string, auto: boolean, branch?: string): Promise<{ pushed?: Shipped["pushed"]; stop?: string }> {
  let res: { status?: string; reason?: string; git?: { commits?: string[] } } | undefined;
  try { res = JSON.parse(readFileSync(resolve(runDir, "result.json"), "utf8")); } catch { /* no result */ }
  const verified = res?.status === "done" || res?.status === "fixed" || (res?.status === "needs-human" && !!res.git?.commits?.length && /push|origin/i.test(res.reason ?? ""));
  if (!verified) return { stop: "only a verified run can be pushed (status done or fixed)" };
  const gitDir = resolve(runDir, "gitdir");
  if (!existsSync(gitDir)) return { stop: "this run has no commits: it was not run with --commit or --push" };
  const repo: Repo = { gitDir, work: resolve(runDir, "work"), runDir, branch: "" };
  repo.branch = branch ?? G(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).out;
  try { return await pushWithApproval(repo, auto); } catch (e) { if (e instanceof GitError) return { stop: e.message }; throw e; }
}
