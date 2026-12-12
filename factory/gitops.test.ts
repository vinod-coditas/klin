import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { cloneRepo, commitAll, GitError, prepareRepo, pushWithApproval, redact, validateRemote } from "./gitops.ts";
import { setPrompter } from "./human.ts";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=Real User", "-c", "user.email=real@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `gitops-${p}-`));

// A "private remote" (bare) plus a developer's clone of it with one commit by the real user on main.
function fixture() {
  const root = tmp("fx");
  const remote = join(root, "remote.git"); git(root, "init", "--bare", "-q", "-b", "main", remote);
  const src = join(root, "src"); git(root, "clone", "-q", remote, src);
  git(src, "checkout", "-q", "-B", "main");
  mkdirSync(join(src, "src")); writeFileSync(join(src, "src", "a.ts"), "export const a = 1;\n");
  git(src, "add", "-A"); git(src, "commit", "-q", "-m", "initial by the user"); git(src, "push", "-q", "origin", "main");
  const runDir = join(root, "run"); mkdirSync(runDir);
  const work = join(runDir, "work"); cpSync(src, work, { recursive: true }); // what prepareWorkdir does: the whole source, .git included
  return { root, remote, src, runDir, work };
}
const log = (cwd: string, ref = "HEAD") => git(cwd, "log", "--format=%an|%ae|%cn|%ce|%s", ref).split("\n");

test("remote URLs: https and ssh only, no credentials, no option or transport injection; secrets are masked", () => {
  assert.equal(validateRemote("https://github.com/acme/private-repo.git"), undefined);
  assert.equal(validateRemote("git@github.com:acme/private-repo.git"), undefined);
  assert.match(validateRemote("https://user:ghp_secret@github.com/acme/r.git")!, /credentials/);
  assert.match(validateRemote("https://token@github.com/acme/r.git")!, /credentials/);
  for (const bad of ["--upload-pack=evil", "ext::sh -c touch /tmp/x", "file:///etc", "/local/path", "http://github.com/a/b", "https://github.com", "", "a b"]) assert.ok(validateRemote(bad), bad);
  assert.equal(redact("fatal: could not read https://user:pw@github.com/a/b"), "fatal: could not read https://***@github.com/a/b");
  process.env.FACTORY_GIT_TOKEN = "tok_12345";
  try { assert.doesNotMatch(redact(`bad token tok_12345 and ${Buffer.from("x-access-token:tok_12345").toString("base64")}`), /tok_12345|eC1hY2Nlc3M/); } finally { delete process.env.FACTORY_GIT_TOKEN; }
});

test("clone: a repo is cloned, a second call updates it, another origin in the same folder is refused", () => {
  const f = fixture(); const dest = join(f.root, "repos");
  const a = cloneRepo(f.remote, dest, { allowLocal: true });
  assert.equal(a.action, "cloned"); assert.ok(existsSync(join(a.dir, "src", "a.ts")));
  writeFileSync(join(f.src, "src", "b.ts"), "export const b = 2;\n"); git(f.src, "add", "-A"); git(f.src, "commit", "-q", "-m", "second"); git(f.src, "push", "-q", "origin", "main");
  assert.equal(cloneRepo(f.remote, dest, { allowLocal: true }).action, "updated");
  assert.ok(existsSync(join(a.dir, "src", "b.ts")));
  const other = join(f.root, "elsewhere", "remote.git"); mkdirSync(join(f.root, "elsewhere")); git(f.root, "init", "--bare", "-q", other); // same folder name, different origin
  assert.throws(() => cloneRepo(other, dest, { allowLocal: true }), /already holds a clone/);
});

test("commits are the factory's: author and committer, unsigned, hooks off, and .git is out of the agents' folder", () => {
  const f = fixture();
  // the developer's own setup would attribute, sign or block the commit: a pre-commit hook that fails, signing on, a different identity
  const hook = join(f.work, ".git", "hooks", "pre-commit"); writeFileSync(hook, "#!/bin/sh\necho hook ran > hook-ran.txt\nexit 1\n"); chmodSync(hook, 0o755);
  git(f.work, "config", "commit.gpgsign", "true"); git(f.work, "config", "user.name", "Real User"); git(f.work, "config", "gpg.program", "false");
  const repo = prepareRepo(f.work, f.runDir, { resuming: false });
  assert.equal(repo.branch, "main");
  assert.equal(existsSync(join(f.work, ".git")), false); // moved out: an agent cannot edit config, hooks or remotes
  assert.ok(existsSync(join(f.runDir, "gitdir", "HEAD")));
  mkdirSync(join(f.work, ".factory")); writeFileSync(join(f.work, ".factory", "spec.md"), "scratch"); mkdirSync(join(f.work, ".opencode")); writeFileSync(join(f.work, ".opencode", "x"), "harness");
  writeFileSync(join(f.work, "src", "a.ts"), "export const a = 2;\n"); writeFileSync(join(f.work, "src", "new.ts"), "export const n = 1;\n");
  const sha = commitAll(repo, "factory: u1 first unit\n\nFactory-Run: r1");
  assert.ok(sha);
  assert.equal(existsSync(join(f.work, "hook-ran.txt")), false); // hooks did not run
  const g = (...a: string[]) => git(f.work, "--git-dir", join(f.runDir, "gitdir"), "--work-tree", f.work, ...a);
  assert.equal(g("log", "-1", "--format=%an|%ae|%cn|%ce"), "Software Factory|software-factory@factory.invalid|Software Factory|software-factory@factory.invalid");
  assert.equal(g("log", "-1", "--format=%G?"), "N"); // not signed
  assert.deepEqual(g("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["src/a.ts", "src/new.ts"]); // no scratch, no harness
  assert.equal(commitAll(repo, "nothing changed"), undefined); // an empty unit makes no empty commit
  assert.match(g("log", "--format=%an", "HEAD~1"), /Real User/); // the user's own history is untouched
});

test("prepare: uncommitted changes in the source are refused, detached HEAD needs a branch, a non-repo is refused unless it is a new project", () => {
  const dirty = fixture(); writeFileSync(join(dirty.work, "src", "a.ts"), "// the user's unsaved work\n");
  assert.throws(() => prepareRepo(dirty.work, dirty.runDir, { resuming: false }), /uncommitted changes/);
  const det = fixture(); git(det.work, "checkout", "-q", "--detach");
  assert.throws(() => prepareRepo(det.work, det.runDir, { resuming: false }), /detached HEAD/);
  const fine = fixture(); git(fine.work, "checkout", "-q", "--detach");
  assert.equal(prepareRepo(fine.work, fine.runDir, { resuming: false, branch: "main" }).branch, "main");
  const plain = tmp("plain"); const w = join(plain, "work"); mkdirSync(w, { recursive: true }); writeFileSync(join(w, "package.json"), "{}");
  assert.throws(() => prepareRepo(w, plain, { resuming: false }), /not a git repository/);
  const np = tmp("np"); const nw = join(np, "work"); mkdirSync(nw, { recursive: true }); writeFileSync(join(nw, "package.json"), "{}");
  const r = prepareRepo(nw, np, { resuming: false, allowInit: true });
  assert.equal(r.branch, "main");
  assert.equal(git(nw, "--git-dir", join(np, "gitdir"), "--work-tree", nw, "log", "-1", "--format=%an|%s"), "Software Factory|factory: scaffold");
  const resumed = fixture(); const first = prepareRepo(resumed.work, resumed.runDir, { resuming: false });
  writeFileSync(join(resumed.work, "src", "a.ts"), "half done\n"); // a resumed run has partial work: not an error
  assert.equal(prepareRepo(resumed.work, resumed.runDir, { resuming: true }).branch, first.branch);
});

test("push: factory commits reach the remote after approval; no force, no push when origin moved, declined, or nobody to ask", async () => {
  const f = fixture();
  const repo = prepareRepo(f.work, f.runDir, { resuming: false });
  writeFileSync(join(f.work, "src", "a.ts"), "export const a = 3;\n"); commitAll(repo, "factory: u1 change");
  try {
    setPrompter(undefined); // no terminal: needs a human or --auto
    assert.match((await pushWithApproval(repo, false)).stop!, /no human is available/);
    setPrompter(async () => "not like this"); // feedback is a decline
    assert.match((await pushWithApproval(repo, false)).stop!, /declined: not like this/);
    setPrompter(async () => "q");
    assert.match((await pushWithApproval(repo, false)).stop!, /factory push <runDir>/);
    assert.equal(log(f.remote, "main").length, 1); // nothing reached the remote
    // somebody else pushes to main meanwhile: the run must not overwrite it
    const other = join(f.root, "other"); git(f.root, "clone", "-q", f.remote, other); writeFileSync(join(other, "x.txt"), "x"); git(other, "add", "-A"); git(other, "commit", "-q", "-m", "teammate"); git(other, "push", "-q", "origin", "main");
    const stale = await pushWithApproval(repo, true);
    assert.match(stale.stop!, /origin\/main has commits this run does not include/);
    assert.equal(log(f.remote, "main").length, 2); // the teammate's commit is intact
    // after the repo is brought up to date (rebased by a human), the approved push goes through
    git(f.work, "--git-dir", join(f.runDir, "gitdir"), "--work-tree", f.work, "pull", "-q", "--rebase", "origin", "main");
    setPrompter(async (q) => { assert.match(q, /approve/); return "y"; });
    const ok = await pushWithApproval(repo, false);
    assert.equal(ok.stop, undefined); assert.equal(ok.pushed!.branch, "main"); assert.equal(ok.pushed!.commits, 1);
    const onRemote = log(f.remote, "main");
    assert.equal(onRemote[0].split("|")[0], "Software Factory");
    assert.match(onRemote[0], /factory: u1 change/);
    assert.match(onRemote.join("\n"), /Real User\|real@example\.com\|Real User\|real@example\.com\|initial by the user/); // history kept
    assert.deepEqual(await pushWithApproval(repo, true), {}); // nothing new: nothing pushed
  } finally { setPrompter(undefined); }
});
