import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { logsRoot } from "./logs.ts";
import { resolve } from "node:path";
import { route } from "./router.ts";
import type { Task } from "./router.ts";

// Backlog = one JSON file per task in backlog/. A task is "picked up" once a run with the same title exists, so the board
// and the run folders stay the only state (nothing to move or keep in sync).
export interface BacklogItem { id: string; title: string; body?: string; src?: string; type: string; size: string; needsHuman: boolean }

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "task";
const read = (p: string) => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")); } catch { return undefined; } };

export function addTask(t: { title: string; body?: string; src?: string }, dir = "backlog"): string {
  if (!t.title.trim()) throw new Error("a task needs a title");
  mkdirSync(dir, { recursive: true });
  let id = slug(t.title), n = 2;
  while (existsSync(resolve(dir, `${id}.json`))) id = `${slug(t.title)}-${n++}`;
  writeFileSync(resolve(dir, `${id}.json`), JSON.stringify(t, null, 2));
  return id;
}

export function listBacklog(dir = "backlog", runsRoot = logsRoot()): BacklogItem[] {
  if (!existsSync(dir)) return [];
  const taken = new Set(existsSync(runsRoot) ? readdirSync(runsRoot).map((r) => read(resolve(runsRoot, r, "run.json"))?.task?.title).filter(Boolean) : []);
  return readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
    const t = read(resolve(dir, f)) as (Task & { src?: string }) | undefined;
    if (!t?.title || taken.has(t.title)) return [];
    const r = route(t);
    return [{ id: f.replace(/\.json$/, ""), title: t.title, body: t.body, src: t.src, type: r.type, size: r.size, needsHuman: r.needsHuman }];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

// Which workflow runs a routed task. Unknown routes are never guessed: a human decides.
export const WORKFLOWS = { fix: "runFix", feature: "runFeature", chore: "runChore", "new-project": "runNewProject" } as const;

export async function runBacklogItem(id: string, auto: boolean, dir = "backlog") {
  const t = read(resolve(dir, `${id}.json`)) as (Task & { src?: string }) | undefined;
  if (!t) throw new Error(`no backlog task ${id}`);
  const r = route(t);
  if (r.type === "unknown" || r.needsHuman) throw new Error(`task is unclear to the router (${r.reasons.join(", ")}); pick the workflow yourself`);
  if (r.type !== "new-project" && !t.src) throw new Error(`task ${id} has no "src" (the repo folder to work on)`);
  const src = t.src ?? "";
  if (r.type === "fix") return (await import("./fixflow.ts")).runFix({ src, task: t });
  const flow = await import("./featureflow.ts");
  return r.type === "feature" ? flow.runFeature({ src, task: t, auto }) : r.type === "chore" ? flow.runChore({ src, task: t, auto }) : flow.runNewProject({ task: t, auto });
}
