import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const SKIP = /(^|[\\/])(\.factory|\.opencode|\.git|node_modules)([\\/]|$)/; // tested on paths relative to the copy root

// Unified diff of source -> sandbox result, scratch and harness dirs excluded. Paths come out as a/... b/... for `git apply`.
export function writePatch(runDir: string, src: string, work: string): string {
  const tmp = resolve(runDir, "patch-tmp");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  cpSync(src, resolve(tmp, "a"), { recursive: true, filter: (p) => !SKIP.test(relative(src, p)) });
  cpSync(work, resolve(tmp, "b"), { recursive: true, filter: (p) => !SKIP.test(relative(work, p)) });
  const d = git(tmp, ["-c", "core.autocrlf=false", "diff", "--no-index", "--no-color", "a", "b"]); // exit 1 = differences found
  rmSync(tmp, { recursive: true, force: true });
  // --no-index prefixes the directory names too (a/a/x, b/b/x); `git apply` wants a/x and b/x
  // diff header forms: modified a/a/x b/b/x, added a/b/x b/b/x, deleted a/a/x b/a/x
  const patch = d.stdout
    .replace(/\r\n/g, "\n")
    .replace(/^diff --git [ab]\/[ab]\/(\S+) [ab]\/[ab]\/(\S+)$/gm, "diff --git a/$1 b/$2")
    .replace(/^(--- a\/)a\//gm, "$1")
    .replace(/^(\+\+\+ b\/)b\//gm, "$1");
  writeFileSync(resolve(runDir, "patch.diff"), patch);
  return patch;
}

// Puts a finished run's change on a new branch of a real repo. Never commits, never touches a dirty tree.
export function applyRun(runDir: string, repo: string): { branch: string; files: number } {
  const res = JSON.parse(readFileSync(resolve(runDir, "result.json"), "utf8").replace(/^﻿/, ""));
  if (res.status !== "fixed" && res.status !== "done") throw new Error(`run status is "${res.status}"; only verified runs can be applied`);
  const patchFile = resolve(runDir, "patch.diff");
  if (!existsSync(patchFile) || !readFileSync(patchFile, "utf8").trim()) throw new Error("run has no patch.diff (nothing changed?)");
  if (git(repo, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") throw new Error(`${repo} is not a git repository`);
  if (git(repo, ["status", "--porcelain"]).stdout.trim()) throw new Error(`${repo} has uncommitted changes; commit or stash them first`);
  const branch = `factory/${runDir.split(/[\\/]/).pop()}`;
  const check = git(repo, ["apply", "--check", "--ignore-whitespace", patchFile]);
  if (check.status !== 0) throw new Error(`patch does not apply cleanly to ${repo}: ${check.stderr.trim().slice(0, 300)}`);
  const co = git(repo, ["checkout", "-b", branch]);
  if (co.status !== 0) throw new Error(`could not create branch ${branch}: ${co.stderr.trim()}`);
  const ap = git(repo, ["apply", "--ignore-whitespace", patchFile]);
  if (ap.status !== 0) throw new Error(`apply failed: ${ap.stderr.trim().slice(0, 300)}`);
  return { branch, files: (readFileSync(patchFile, "utf8").match(/^diff --git /gm) ?? []).length };
}
