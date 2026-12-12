import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logsRoot, scrub } from "./logs.ts";
import { readRun } from "./reportstate.ts";
import type { RunView } from "./reportstate.ts";
import { STAGES } from "./stages.ts";

// Factory Floor reporting (buildathon): one tile per team. A separate process follows the run folders and posts:
//   pipeline once (our stage list), a heartbeat every minute and at every stage/status change, and done when the whole job is finished.
// It reads files only, so it keeps reporting while the orchestrator is blocked inside an agent step. The server address and team token come from
// the environment (FACTORY_REPORT_URL, FACTORY_REPORT_TOKEN), never from a file. A failed report is logged and forgotten: it must never stop a run.
export type Status = "working" | "waiting_on_human" | "blocked" | "done";
export interface ReporterOpts {
  url: string; token: string;
  root?: string; // run folders live here (default: the factory logs folder)
  since: number; // only runs started at or after this time (ms) are reported
  pinned?: string; // report exactly this run folder instead of following the newest
  intervalMs?: number; tickMs?: number;
  graceMs?: number; // after the last run finished OK, wait this long for more work (a new issue) before sending done
  exitAfterDone?: boolean; idleExitMs?: number;
  repo?: string; fetch?: typeof fetch; now?: () => number;
}
export interface Snapshot { runs: RunView[]; current?: RunView }

const RUN_DIR = /^(fix|feature|chore|new-project)-(\d{13})$/;
const RATE_CAP = 28; // the server allows 30 a minute
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const endpointOf = (u: string): string => (/\/v1\/events\/?$/.test(u) ? u : `${u.replace(/\/+$/, "")}/v1/events`);

export function discoverRuns(root: string, since: number, pinned?: string): string[] {
  if (pinned) return [resolve(pinned)];
  if (!existsSync(root)) return [];
  return readdirSync(root).map((d) => ({ d, m: RUN_DIR.exec(d) })).filter((x) => x.m && Number(x.m[2]) >= since)
    .sort((a, b) => Number(a.m![2]) - Number(b.m![2])).map((x) => resolve(root, x.d));
}

export class Reporter {
  o: Required<Pick<ReporterOpts, "intervalMs" | "tickMs" | "graceMs" | "idleExitMs">> & ReporterOpts;
  root: string;
  pipelineOk = false; lastPipelineTry = 0; lastBeat = -Infinity; lastKey = ""; doneFor = "";
  sent: number[] = []; timer?: ReturnType<typeof setInterval>; stopped = false; busy = false;
  constructor(o: ReporterOpts) {
    const given = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)); // an option passed as undefined must not wipe out its default
    this.o = { intervalMs: 60_000, tickMs: 2_000, graceMs: 90_000, idleExitMs: 3_600_000, ...given } as Reporter["o"];
    this.root = o.root ?? logsRoot();
  }
  now = (): number => (this.o.now ? this.o.now() : Date.now());

  // Every message and the server's answer, for the judges ("leave a trail"). The token is never written.
  trail(rec: Record<string, unknown>): void {
    try { mkdirSync(this.root, { recursive: true }); appendFileSync(resolve(this.root, "reporter.jsonl"), `${JSON.stringify({ ts: new Date(this.now()).toISOString(), ...rec })}\n`); } catch { /* the trail is best effort */ }
  }

  async post(payload: Record<string, unknown>): Promise<{ ok: boolean; code: number; problems?: unknown }> {
    const t = this.now();
    this.sent = this.sent.filter((x) => t - x < 60_000);
    if (this.sent.length >= RATE_CAP) { this.trail({ type: payload.type, skipped: "local rate limit" }); return { ok: false, code: 0 }; }
    this.sent.push(t);
    try {
      const f = this.o.fetch ?? fetch;
      const r = await f(endpointOf(this.o.url), {
        method: "POST", headers: { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
      });
      let problems: unknown; try { problems = ((await r.json()) as { problems?: unknown }).problems; } catch { /* no body */ }
      this.trail({ type: payload.type, stage: payload.stage, status: payload.status, code: r.status, problems });
      return { ok: r.ok, code: r.status, problems };
    } catch (e) {
      const why = (e as { cause?: { code?: string; message?: string } }).cause; // Node's "fetch failed" hides the real reason here (ENOTFOUND, ECONNREFUSED, ETIMEDOUT...)
      const msg = `${(e as Error).message ?? e}${why ? ` (${why.code ?? why.message ?? ""})` : ""}`;
      this.trail({ type: payload.type, error: scrub(msg).slice(0, 200) });
      return { ok: false, code: 0 };
    }
  }

  snapshot(): Snapshot {
    const runs = discoverRuns(this.root, this.o.since, this.o.pinned).map((d) => readRun(d, this.now())).filter((r): r is RunView => !!r);
    return { runs, current: runs[runs.length - 1] };
  }

  statusOf(v: RunView | undefined): Status {
    if (!v || v.outcome === undefined) return "working";
    if (v.outcome === "needs-human") return "waiting_on_human";
    if (v.outcome === "blocked") return "blocked";
    if (v.pushRequested && !v.pushed) return "working"; // verified, but still shipping
    return this.now() - (v.finishedAt ?? 0) >= this.o.graceMs ? "done" : "working"; // done is for the whole job: wait for more work first
  }

  nowLine(v: RunView | undefined, st: Status): string {
    if (!v) return "waiting for a run to start";
    const what = v.title ? `: ${v.title}` : "";
    if (st === "done") return `${v.kind} finished${what}`;
    if (v.outcome === "done") return `${v.kind} finished, ${v.pushRequested && !v.pushed ? "shipping" : "checking for new work"}`;
    if (v.outcome === "needs-human") return `${v.kind} needs a person: ${scrub(v.reason ?? "")}`;
    if (v.outcome === "blocked") return `${v.kind} stopped: ${scrub(v.reason ?? "")}`;
    const parts = [v.kind, v.running && v.phase ? v.phase : v.stage];
    if (v.units.total > 0 && (v.stage === "test-first" || v.stage === "build")) parts.push(`unit ${Math.min(v.units.done + 1, v.units.total)}/${v.units.total}`);
    return parts.join(" · ") + what;
  }

  heartbeat(snap: Snapshot, st: Status): Record<string, unknown> {
    const v = snap.current;
    const sum = <T>(f: (r: RunView) => T, add: (a: T, b: T) => T, zero: T): T => snap.runs.reduce((a, r) => add(a, f(r)), zero);
    const units = sum((r) => r.units, (a, b) => ({ total: a.total + b.total, done: a.done + b.done }), { total: 0, done: 0 });
    const by: Record<string, { input: number; output: number; cacheRead: number; calls: number }> = {};
    for (const r of snap.runs) for (const [m, u] of Object.entries(r.usage)) { const x = (by[m] ??= { input: 0, output: 0, cacheRead: 0, calls: 0 }); x.input += u.input; x.output += u.output; x.cacheRead += u.cacheRead; x.calls += u.calls; }
    const repo = this.o.repo ?? v?.repo;
    return {
      type: "heartbeat", stage: v?.stage ?? STAGES[0], status: st, now: cut(this.nowLine(v, st), 200),
      ...(units.total ? { progress: { done: units.done, total: units.total } } : {}),
      ...(v?.tests ? { tests: v.tests } : {}),
      agents_active: v?.running ? 1 : 0,
      human_interventions: sum((r) => r.humans, (a, b) => a + b, 0),
      ...(repo ? { links: { repo } } : {}),
      usage: {
        llm_calls: Object.values(by).reduce((a, u) => a + u.calls, 0),
        by_model: Object.entries(by).map(([model, u]) => ({ model, input_tokens: u.input, output_tokens: u.output, cache_read_tokens: u.cacheRead })),
      },
    };
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const t = this.now();
      const snap = this.snapshot(), v = snap.current, st = this.statusOf(v);
      const stage = v?.stage ?? STAGES[0];
      if (!this.pipelineOk) { // the stage list goes first; retry (not faster than every 10 s) until the server accepts it
        if (t - this.lastPipelineTry < 10_000 && this.lastPipelineTry) return;
        this.lastPipelineTry = t;
        const r = await this.post({ type: "pipeline", stages: [...STAGES], stage });
        if (r.ok) this.pipelineOk = true; else return;
      }
      if (st === "done" && v && this.doneFor !== v.runDir) {
        const r = await this.post({ type: "done", message: cut(this.nowLine(v, st), 200), ...(this.o.repo ?? v.repo ? { links: { repo: this.o.repo ?? v.repo } } : {}) });
        if (r.ok) { this.doneFor = v.runDir; if (this.o.exitAfterDone) this.stop(); }
        return;
      }
      const key = `${stage}|${st}`;
      if (key !== this.lastKey || t - this.lastBeat >= this.o.intervalMs) {
        this.lastKey = key; this.lastBeat = t;
        await this.post(this.heartbeat(snap, st));
      }
      if (this.o.exitAfterDone && v && st !== "working" && t - v.lastActivity > this.o.idleExitMs) this.stop(); // stopped or finished long ago: do not linger forever
    } catch (e) {
      this.trail({ error: scrub(String((e as Error).message ?? e)).slice(0, 200) }); // reading a half-written file etc.: try again next tick
    } finally { this.busy = false; }
  }

  start(): void { void this.tick(); this.timer = setInterval(() => void this.tick(), this.o.tickMs); }
  stop(): void { if (this.stopped) return; this.stopped = true; if (this.timer) clearInterval(this.timer); this.onStop?.(); } // once only: onStop calls back into stop()
  onStop?: () => void;
}

// One reporter per factory: a second one would double every heartbeat and eat the rate limit.
const lockFile = (root: string) => resolve(root, "reporter.pid");
export function reporterAlive(root = logsRoot()): number | undefined {
  try {
    const pid = Number(readFileSync(lockFile(root), "utf8").trim());
    if (!pid) return undefined;
    process.kill(pid, 0); // throws when no such process
    return pid;
  } catch { return undefined; }
}

export async function runReporterCli(args: string[]): Promise<void> {
  const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const dry = args.includes("--dry-run"); // print what would be sent; needs no server
  const url = process.env.FACTORY_REPORT_URL ?? "", token = process.env.FACTORY_REPORT_TOKEN ?? "";
  if (!dry && (!url || !token)) { console.error("set FACTORY_REPORT_URL (the Factory Floor server, e.g. http://host:8787) and FACTORY_REPORT_TOKEN (your team token) in this shell, or use --dry-run"); process.exit(2); }
  const root = logsRoot();
  const other = reporterAlive(root);
  if (other && other !== process.pid) { console.error(`a reporter is already running (pid ${other})`); process.exit(1); }
  mkdirSync(root, { recursive: true });
  writeFileSync(lockFile(root), String(process.pid));
  const fake: typeof fetch = async (_u, init) => { console.log(String((init as { body?: string }).body)); return new Response("{}", { status: 202 }); };
  const rep = new Reporter({
    url: url || "http://dry-run", token: token || "dry-run", root, since: flag("since") !== undefined ? Number(flag("since")) : Date.now(), pinned: flag("run"),
    intervalMs: Number(process.env.FACTORY_REPORT_INTERVAL_MS) || undefined, graceMs: process.env.FACTORY_REPORT_GRACE_SEC ? Number(process.env.FACTORY_REPORT_GRACE_SEC) * 1000 : undefined,
    exitAfterDone: args.includes("--exit-after-done"), repo: process.env.FACTORY_REPORT_REPO, fetch: dry ? fake : undefined,
  });
  const quit = () => { rep.stop(); try { if (readFileSync(lockFile(root), "utf8").trim() === String(process.pid)) rmSync(lockFile(root)); } catch { /* already gone */ } process.exit(0); };
  rep.onStop = quit;
  process.on("SIGINT", quit); process.on("SIGTERM", quit);
  console.error(`reporting to ${dry ? "(dry run)" : endpointOf(url)}; following runs in ${root}${flag("run") ? ` (pinned: ${flag("run")})` : ""}`);
  rep.start();
  await new Promise(() => {});
}

// `factory run` / `factory resume` start the reporter themselves when it is configured, so nobody has to remember a second terminal.
export function spawnReporter(extra: string[]): void {
  if (process.env.FACTORY_REPORT === "off" || !process.env.FACTORY_REPORT_URL || !process.env.FACTORY_REPORT_TOKEN) return;
  if (reporterAlive()) return;
  const cli = resolve(dirname(fileURLToPath(import.meta.url)), "cli.ts");
  try { spawn(process.execPath, ["--experimental-strip-types", cli, "report", "--exit-after-done", ...extra], { detached: true, stdio: "ignore", env: process.env, windowsHide: true }).unref(); } catch { /* reporting is optional */ }
}
