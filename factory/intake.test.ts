import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRepos, parseIntake, repoConfig, runRequest } from "./intake.ts";
import type { Deps, FlowOpts } from "./intake.ts";
import { setPrompter } from "./human.ts";

// No git, no network, no Docker: clone and the workflows are fakes that record how they were called.
function fake(repoFiles: Record<string, string> = {}, cloneFails = false) {
  const calls: { clone: string[]; flow: { kind: string; o: FlowOpts }[] } = { clone: [], flow: [] };
  const dir = mkdtempSync(join(tmpdir(), "intake-"));
  for (const [f, body] of Object.entries(repoFiles)) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), body); }
  const run = (kind: string) => async (o: FlowOpts) => { calls.flow.push({ kind, o }); return { status: kind === "fix" ? "fixed" : "done", runDir: "run-1", workDir: "run-1/work" }; };
  const deps: Deps = {
    clone: (u) => { calls.clone.push(u); if (cloneFails) throw new Error("Authentication failed"); return { dir, action: "cloned" }; },
    flows: { fix: run("fix"), feature: run("feature"), chore: run("chore"), "new-project": run("new-project") },
  };
  return { calls, deps, dir };
}
const FIX = "Fix the password reset bug in https://github.com/acme/app, the email is never sent.";

test("intake: repo URLs are found by pattern, normalised, and stripped from the task text", () => {
  assert.deepEqual(findRepos("see https://github.com/acme/app/issues/12. and git@github.com:acme/lib.git!").map((f) => f.repo), ["https://github.com/acme/app", "git@github.com:acme/lib.git"]);
  assert.deepEqual(findRepos("https://user:pw@github.com/acme/app and https://github.com/acme and https://example.com").map((f) => f.repo), []); // credentials, no repo path
  const a = parseIntake(FIX);
  assert.equal(a.repo, "https://github.com/acme/app");
  assert.equal(a.title, "Fix the password reset bug, the email is never sent.");
  assert.doesNotMatch(a.body, /github/);
  assert.equal(parseIntake("In https://github.com/acme/app add a coupon expiry date.").title, "add a coupon expiry date.");
  assert.equal(parseIntake("Fix it, docs at https://docs.example.com/guide/start and repo https://github.com/acme/app").body.includes("docs.example.com"), true); // other links stay
  const hosts = parseIntake("fix x in https://gitlab.com/acme/app");
  assert.equal(hosts.repo, undefined); assert.deepEqual(hosts.blocked, ["https://gitlab.com/acme/app"]);
  assert.equal(parseIntake("a https://github.com/acme/one and https://github.com/acme/two").repo, undefined); // ambiguous: never picked silently
  process.env.FACTORY_GIT_HOSTS = "github.com, git.mycorp.com";
  try { assert.equal(parseIntake("fix x in https://git.mycorp.com/team/app").repo, "https://git.mycorp.com/team/app"); } finally { delete process.env.FACTORY_GIT_HOSTS; }
});

test("intake: factory.json supplies how to start the app and the checks, and is validated", () => {
  const { dir } = fake({ "factory.json": JSON.stringify({ ui: { command: "npm run dev", url: "http://localhost:5173" }, checks: { lint: "npm run lint" } }) });
  assert.deepEqual(repoConfig(dir), { ui: { command: "npm run dev", url: "http://localhost:5173" }, checks: { lint: "npm run lint" } });
  assert.deepEqual(repoConfig(fake().dir), {});
  assert.match(repoConfig(fake({ "factory.json": JSON.stringify({ ui: { command: "x", url: "https://example.com" } }) }).dir).error!, /"ui" must be/);
  assert.match(repoConfig(fake({ "factory.json": "{nope" }).dir).error!, /not valid JSON/);
});

test("run: free text -> clone -> the router's workflow with per-unit commits, no push unless asked", async () => {
  const f = fake({ "factory.json": JSON.stringify({ ui: { command: "npm run dev", url: "http://localhost:5173" } }) });
  const out = await runRequest(FIX, { auto: true, push: false }, f.deps);
  assert.equal(out.status, "fixed"); assert.equal(out.kind, "fix");
  assert.deepEqual(f.calls.clone, ["https://github.com/acme/app"]);
  const { kind, o } = f.calls.flow[0];
  assert.equal(kind, "fix"); assert.equal(o.src, f.dir);
  assert.equal(o.task.title, "Fix the password reset bug, the email is never sent.");
  assert.deepEqual(o.task.source, { text: FIX, repo: "https://github.com/acme/app" }); // the original request is kept with the run
  assert.deepEqual(o.task.ui, { command: "npm run dev", url: "http://localhost:5173" });
  assert.deepEqual(o.git, { commit: true, push: false, branch: undefined });
  const f2 = fake();
  await runRequest("In https://github.com/acme/app add a coupon expiry date to the cart so expired codes are rejected.", { auto: true, push: true, branch: "main" }, f2.deps);
  assert.equal(f2.calls.flow[0].kind, "feature"); assert.deepEqual(f2.calls.flow[0].o.git, { commit: true, push: true, branch: "main" });
});

test("run: hosts that are not allowed, several repos, no repo, and a failed clone all stop without guessing", async () => {
  const blocked = fake();
  const b = await runRequest("Fix the login bug in https://gitlab.com/acme/app", { auto: true, push: false }, blocked.deps);
  assert.match(b.reason!, /host not allowed: gitlab\.com/); assert.equal(blocked.calls.clone.length, 0);
  const many = fake();
  const m = await runRequest("Fix the bug, repos https://github.com/acme/one and https://github.com/acme/two", { auto: true, push: false }, many.deps);
  assert.equal(m.status, "needs-human"); assert.match(m.reason!, /several repositories/); assert.equal(many.calls.clone.length, 0);
  const none = fake();
  const n = await runRequest("Fix the login bug where the email is never sent", { auto: true, push: false }, none.deps);
  assert.match(n.reason!, /names no repository/); assert.equal(none.calls.flow.length, 0);
  const bad = await runRequest(FIX, { auto: true, push: false }, fake({}, true).deps);
  assert.match(bad.reason!, /could not get the repository: Authentication failed/);
  assert.match((await runRequest("   ", { auto: true, push: false }, fake().deps)).reason!, /no problem statement/);
  assert.match((await runRequest("x".repeat(25_000), { auto: true, push: false }, fake().deps)).reason!, /too long/);
  const cfg = fake({ "factory.json": "{broken" });
  assert.match((await runRequest(FIX, { auto: true, push: false }, cfg.deps)).reason!, /factory\.json is not valid JSON/); assert.equal(cfg.calls.flow.length, 0);
});

test("run: an unsure router never guesses under --auto; a human picks, picks a repo, or types the missing one", async () => {
  const unsure = "Please look at https://github.com/acme/app and make it better";
  const f = fake();
  assert.match((await runRequest(unsure, { auto: true, push: false }, f.deps)).reason!, /could not tell what kind of task/);
  assert.equal(f.calls.flow.length, 0);
  try {
    setPrompter(async (q) => (/\[c\] chore/.test(q) ? "c" : "n/a"));
    const f2 = fake(); const r = await runRequest(unsure, { auto: false, push: false }, f2.deps);
    assert.equal(r.kind, "chore"); assert.equal(f2.calls.flow[0].kind, "chore");
    setPrompter(async (q) => (/\[2\] https/.test(q) ? "2" : "x"));
    const f3 = fake(); await runRequest("Fix the bug, repos https://github.com/acme/one and https://github.com/acme/two", { auto: false, push: false }, f3.deps);
    assert.deepEqual(f3.calls.clone, ["https://github.com/acme/two"]);
    setPrompter(async (q) => (/Which repository/.test(q) ? "https://github.com/acme/app" : "x"));
    const f4 = fake(); await runRequest("Fix the login bug where the email is never sent", { auto: false, push: false }, f4.deps);
    assert.deepEqual(f4.calls.clone, ["https://github.com/acme/app"]);
    setPrompter(async (q) => (/Which repository/.test(q) ? "https://gitlab.com/a/b" : "x"));
    const f5 = fake(); assert.match((await runRequest("Fix the login bug where the email is never sent", { auto: false, push: false }, f5.deps)).reason!, /host not allowed/);
    assert.equal(f5.calls.clone.length, 0); // even a typed URL must be on an allowed host
  } finally { setPrompter(undefined); }
});

test("run: a new project needs no repo and is never pushed", async () => {
  const f = fake();
  const out = await runRequest("Build a new todo list app with a small API and a page to add and complete items", { auto: true, push: false }, f.deps);
  assert.equal(out.kind, "new-project"); assert.equal(f.calls.clone.length, 0);
  assert.deepEqual(f.calls.flow[0].o.git, { commit: true, push: false, branch: undefined });
  assert.match((await runRequest("Build a new todo list app", { auto: true, push: true }, fake().deps)).reason!, /no remote to push to/);
});

test("git auth errors say which credential was used (no git is run; the token value is never shown)", async () => {
  const { authHint } = await import("./gitops.ts");
  const err = "remote: Write access to repository not granted. fatal: unable to access 'https://github.com/o/r/': The requested URL returned error: 403";
  const was = process.env.FACTORY_GIT_TOKEN;
  try {
    delete process.env.FACTORY_GIT_TOKEN;
    assert.match(authHint(err, "https://github.com/o/r"), /FACTORY_GIT_TOKEN is not set.*stored git credential.*without access/);
    process.env.FACTORY_GIT_TOKEN = "ghp_secretvalue123456";
    const h = authHint(err, "https://github.com/o/r");
    assert.match(h, /FACTORY_GIT_TOKEN is set, so ONLY that token was sent.*Contents: Read and write/); assert.doesNotMatch(h, /secretvalue/);
    assert.match(authHint("Permission denied (publickey).", "git@github.com:o/r.git"), /ssh-agent/);
    assert.equal(authHint("some unrelated failure", "https://github.com/o/r"), "");
  } finally { if (was === undefined) delete process.env.FACTORY_GIT_TOKEN; else process.env.FACTORY_GIT_TOKEN = was; }
});

test("auto push: switched on by FACTORY_AUTO_PUSH (off with --no-push); a new project never pushes, even when push is implied", async () => {
  const { autoPushOn } = await import("./gitops.ts");
  const was = process.env.FACTORY_AUTO_PUSH;
  try {
    delete process.env.FACTORY_AUTO_PUSH; assert.equal(autoPushOn(), false);
    process.env.FACTORY_AUTO_PUSH = "1"; assert.equal(autoPushOn(), true);
    process.env.FACTORY_AUTO_PUSH = "no"; assert.equal(autoPushOn(), false);
  } finally { if (was === undefined) delete process.env.FACTORY_AUTO_PUSH; else process.env.FACTORY_AUTO_PUSH = was; }
  const f = fake();
  const out = await runRequest("Build a new todo list app with a small API and a page to add and complete items", { auto: true, push: true, explicitPush: false }, f.deps); // implied by the environment, not asked for
  assert.equal(out.kind, "new-project"); assert.equal(f.calls.flow[0].o.git.push, false);
  assert.match((await runRequest("Build a new todo list app", { auto: true, push: true, explicitPush: true }, fake().deps)).reason!, /no remote to push to/); // asked for explicitly: still refused
});
