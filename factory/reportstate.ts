import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isReviewStep, stageFor } from "./stages.ts";
import type { Stage } from "./stages.ts";

// What the reporter knows about one run, read from the run folder only (audit.jsonl, agents/*/meta.json, run.json, result.json).
// The orchestrator blocks on child processes while an agent works, so nothing inside it could report on a timer: this is read from outside.
export interface RunView {
  runDir: string; kind: string; title: string; repo?: string;
  stage: Stage;
  running: boolean; phase?: string; // an agent step is in flight, and which
  outcome?: "done" | "needs-human" | "blocked"; reason?: string; finishedAt?: number; lastActivity: number;
  pushRequested: boolean; pushed: boolean; commits: number;
  units: { total: number; done: number };
  tests?: { passed: number; failed: number };
  humans: number; // audit entries a person answered (mode "human")
  usage: Record<string, { input: number; output: number; cacheRead: number; calls: number }>; // by model, whole run
}

type Row = Record<string, any>;
const AGENT_STALE_MS = Number(process.env.FACTORY_REPORT_AGENT_STALE_MS) || 25 * 60_000; // longer than agentTimeoutSec: older "running" is a crash
const readJson = <T>(p: string): T | undefined => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")) as T; } catch { return undefined; } };
const readRows = (p: string): Row[] => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Row]; } catch { return []; } }) : []);
const mtime = (p: string): number => { try { return statSync(p).mtimeMs; } catch { return 0; } };
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

export function readRun(runDir: string, nowMs = Date.now()): RunView | undefined {
  const meta = readJson<{ kind?: string; task?: { title?: string; source?: { repo?: string } }; git?: { push?: boolean } }>(resolve(runDir, "run.json"));
  if (!meta?.kind) return undefined;
  const v: RunView = {
    runDir, kind: meta.kind, title: meta.task?.title ?? "", repo: meta.task?.source?.repo, stage: "understand", running: false, lastActivity: 0,
    pushRequested: !!meta.git?.push, pushed: false, commits: 0, units: { total: 0, done: 0 }, humans: 0, usage: {},
  };
  const ids = new Set<string>(), done = new Set<string>();
  let reviewed = false, choreDone = false;
  for (const e of readRows(resolve(runDir, "audit.jsonl"))) {
    const step: string = e.step === "agent-start" ? String(e.phase ?? "") : String(e.step ?? "");
    if (e.mode === "human") v.humans++;
    if (e.agent && e.usage && e.model) { // the result row of one agent step
      const u = (v.usage[String(e.model)] ??= { input: 0, output: 0, cacheRead: 0, calls: 0 });
      u.input += num(e.usage.input); u.output += num(e.usage.output) + num(e.usage.reasoning); u.cacheRead += num(e.usage.cacheRead); u.calls += num(e.usage.steps) || 1;
    }
    if ((e.step === "plan" || e.step === "change-applied") && Array.isArray(e.units)) for (const id of e.units) ids.add(String(id));
    if (e.step === "green" && e.unit) done.add(String(e.unit));
    if (e.step === "chore-green") choreDone = true;
    if (e.step === "commit") v.commits++;
    if (e.step === "push" && e.pushed) v.pushed = true;
    if (e.step === "baseline") v.tests = { passed: num(e.passed), failed: Array.isArray(e.failed) ? e.failed.length : num(e.failed) };
    else if (e.step === "green" || e.step === "chore-green") v.tests = { passed: num(e.passed), failed: 0 };
    else if (e.step === "final-gate") v.tests = { passed: v.tests?.passed ?? 0, failed: (Array.isArray(e.failed) ? e.failed.length : 0) + (Array.isArray(e.broke) ? e.broke.length : 0) };
    else if (e.step === "regression-diff" && Array.isArray(e.newlyFailing)) v.tests = { passed: v.tests?.passed ?? 0, failed: e.newlyFailing.length };
    v.stage = stageFor(step, v.stage, reviewed);
    if (isReviewStep(step)) reviewed = true;
  }
  v.units = v.kind === "chore" ? { total: 1, done: choreDone ? 1 : 0 } : { total: ids.size, done: Math.min(done.size, ids.size || done.size) };

  // Activity: the audit log and the newest agent record. A result.json older than that belongs to an earlier attempt (resume): the run is live again.
  const ad = resolve(runDir, "agents");
  let last = mtime(resolve(runDir, "audit.jsonl"));
  if (existsSync(ad)) {
    const dirs = readdirSync(ad).sort();
    const newest = dirs[dirs.length - 1];
    if (newest) {
      const mp = resolve(ad, newest, "meta.json");
      const m = readJson<{ status?: string; phase?: string }>(mp);
      const t = mtime(mp);
      last = Math.max(last, t);
      if (m?.status === "running" && nowMs - t < AGENT_STALE_MS) { v.running = true; v.phase = m.phase; }
    }
  }
  v.lastActivity = last;
  const rp = resolve(runDir, "result.json");
  const res = readJson<{ status?: string; reason?: string; git?: { pushed?: unknown } }>(rp);
  if (res?.status && mtime(rp) >= last) {
    v.finishedAt = mtime(rp); v.reason = res.reason; v.running = false;
    v.outcome = res.status === "done" || res.status === "fixed" ? "done" : res.status === "needs-human" ? "needs-human" : "blocked";
    if (res.git?.pushed) v.pushed = true;
  }
  return v;
}
