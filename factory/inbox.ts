import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Change requests sent to a run from another terminal (`factory amend`). The run folder is the mailbox, so no connection to the
// running process is needed: the orchestrator reads it at checkpoints (between units, before the final gate). `--now` also drops a
// NOW marker and kills the run's current container; sandbox.dockerRun turns that into a ChangeRequested interrupt.
export interface Change { id: string; seq: number; text: string; now: boolean; ts: string }

const dir = (runDir: string, sub = "") => resolve(runDir, "inbox", sub);
const fileOf = (runDir: string, seq: number, sub = "") => resolve(dir(runDir, sub), `${String(seq).padStart(3, "0")}.json`);

export function postChange(runDir: string, text: string, now = false): Change {
  mkdirSync(dir(runDir), { recursive: true });
  const used = ["", "applied", "ignored"].flatMap((s) => (existsSync(dir(runDir, s)) ? readdirSync(dir(runDir, s)).map((f) => parseInt(f, 10)) : []));
  const seq = 1 + Math.max(0, ...used.filter(Number.isFinite));
  const change: Change = { id: `c${seq}`, seq, text, now, ts: new Date().toISOString() };
  writeFileSync(fileOf(runDir, seq), JSON.stringify(change, null, 2));
  if (now) writeFileSync(dir(runDir, "NOW"), change.id);
  return change;
}

export function pendingChanges(runDir: string): Change[] {
  if (!existsSync(dir(runDir))) return [];
  return readdirSync(dir(runDir)).filter((f) => /^\d+\.json$/.test(f)).sort()
    .map((f) => JSON.parse(readFileSync(resolve(dir(runDir), f), "utf8")) as Change);
}

export function settle(runDir: string, c: Change, how: "applied" | "ignored"): void {
  mkdirSync(dir(runDir, how), { recursive: true });
  renameSync(fileOf(runDir, c.seq), fileOf(runDir, c.seq, how));
}

export const urgentPending = (runDir: string): boolean => existsSync(dir(runDir, "NOW"));
export const clearUrgent = (runDir: string): void => rmSync(dir(runDir, "NOW"), { force: true });

// Kills the containers of this run (agent step or test run in flight). Containers are labelled with their work dir by sandbox.dockerRun.
export function killRunContainers(runDir: string): number {
  const ls = spawnSync("docker", ["ps", "-q", "--filter", `label=factory.workdir=${resolve(runDir, "work")}`], { encoding: "utf8" });
  const ids = (ls.stdout ?? "").split(/\s+/).filter(Boolean);
  if (ids.length) spawnSync("docker", ["kill", ...ids], { encoding: "utf8" });
  return ids.length;
}
