import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Per-agent run records, so a run can be traced afterwards: <runDir>/agents/<seq>-<phase>/ holds the prompt the agent was given, the raw
// event stream it produced (tool calls, text, tokens), its final reply and a meta.json (status, timing, files changed, violations).
// <runDir>/audit.jsonl stays the orchestrator's decision log; `factory log <runDir>` merges both into one timeline.
// Where every run (and so every log) lives: <factory root>/factory-logs, whatever folder the command is typed in. FACTORY_LOGS_DIR overrides it
// (relative paths are taken from the factory root), e.g. to keep logs on a shared drive.
export const logsRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "..", process.env.FACTORY_LOGS_DIR || "factory-logs");
const CAP = 5 * 1024 * 1024; // one transcript never exceeds 5 MB

// Anything that looks like a key in the environment, and credentials inside URLs, never reach a log file.
export function scrub(s: string): string {
  let out = s.replace(/(\/\/)[^/@\s:]+(?::[^/@\s]*)?@/g, "$1***@");
  for (const [k, v] of Object.entries(process.env)) if (v && v.length >= 8 && /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i.test(k)) out = out.split(v).join("***");
  return out;
}
const cap = (s: string) => (s.length > CAP ? s.slice(0, CAP) + "\n…[truncated]\n" : s);

export const agentsDir = (runDir: string) => resolve(runDir, "agents");
export function nextSeq(runDir: string): number {
  const d = agentsDir(runDir);
  return existsSync(d) ? readdirSync(d).length + 1 : 1;
}

export interface AgentMeta {
  seq: number; phase: string; agent: string; model: string; startedAt: string; seconds?: number;
  status: "running" | "ok" | "failed" | "violation" | "provider-error";
  code?: number; changed?: string[]; violations?: string[]; usage?: unknown; providerError?: string;
}
export function openAgentLog(runDir: string, m: AgentMeta, prompt: string): string {
  const dir = resolve(agentsDir(runDir), `${String(m.seq).padStart(3, "0")}-${m.phase}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "prompt.md"), scrub(cap(prompt)));
  writeFileSync(resolve(dir, "meta.json"), JSON.stringify(m, null, 2)); // status "running": a step that crashed mid-way is still visible
  return dir;
}
export function closeAgentLog(dir: string, m: AgentMeta, io: { stdout: string; stderr: string; reply: string }): void {
  writeFileSync(resolve(dir, "events.jsonl"), scrub(cap(io.stdout)));
  if (io.stderr) writeFileSync(resolve(dir, "stderr.txt"), scrub(cap(io.stderr)));
  writeFileSync(resolve(dir, "reply.md"), scrub(io.reply));
  writeFileSync(resolve(dir, "meta.json"), JSON.stringify(m, null, 2));
}

// One line per tool call / message in an agent's raw OpenCode event stream. Tolerant: unknown event shapes are skipped.
export function summarizeEvents(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line); const p = e.part ?? {};
      if (e.type === "tool_use" || p.type === "tool") {
        const inp = p.state?.input ?? p.input ?? {};
        const arg = inp.filePath ?? inp.path ?? inp.command ?? inp.pattern ?? "";
        out.push(`tool ${p.tool ?? "?"}${arg ? ` ${String(arg).replace(/\s+/g, " ").slice(0, 120)}` : ""}${p.state?.status && p.state.status !== "completed" ? ` [${p.state.status}]` : ""}`);
      } else if (e.type === "text" && typeof p.text === "string") out.push(`said: ${p.text.replace(/\s+/g, " ").slice(0, 160)}`);
      else if (e.type === "error") out.push(`ERROR: ${String(e.error?.message ?? "").slice(0, 160)}`);
    } catch { /* not an event line */ }
  }
  return out;
}

const readLines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
const t = (ts?: string) => (ts ? ts.slice(11, 19) : "        ");

// Readable timeline of a whole run: orchestrator decisions and agent steps in time order. detail=true adds each agent's tool calls.
// One audit event as one short line (shared by `factory watch`).
export function auditLine(e: Record<string, any>): string {
  const t = String(e.ts ?? "").slice(11, 19);
  if (e.step === "agent-start") return `${t} #${e.seq} ${e.phase} -> ${e.agent} started`;
  if (e.agent) return `${t} #${e.seq ?? "?"} ${e.step} <- ${e.agent} ${e.code ? "exit " + e.code : "ok"} ${Math.round((e.seconds ?? 0) * 10) / 10}s${e.providerError ? " PROVIDER ERROR " + e.providerError : ""}`;
  const { ts, actor, step, ...rest } = e;
  const keep = Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}=${(typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " ").slice(0, 100)}`);
  return `${t} ${step}${keep.length ? " " + keep.join(" ") : ""}`;
}

export function timeline(runDir: string, o: { detail?: boolean } = {}): string {
  const lines: string[] = [];
  const meta = (() => { try { return JSON.parse(readFileSync(resolve(runDir, "run.json"), "utf8")); } catch { return undefined; } })();
  if (meta) lines.push(`# ${meta.kind}: ${meta.task?.title ?? ""}`, "");
  const rows: { ts: string; text: string; extra: string[] }[] = [];
  const agentSeqs = new Set<number>();
  for (const e of readLines(resolve(runDir, "audit.jsonl"))) {
    if (e.seq != null && e.agent) agentSeqs.add(e.seq);
    const { ts, actor, step, agent, seq, log, ...rest } = e;
    if (step === "agent-start") { rows.push({ ts, text: `#${seq} ${e.phase} → ${agent} (${e.model}) started`, extra: [] }); continue; }
    const bits: string[] = [];
    if (e.agent) {
      bits.push(`#${seq ?? "?"} ${step} ← ${agent}`, e.code ? `exit ${e.code}` : "ok", `${Math.round((e.seconds ?? 0) * 10) / 10}s`);
      if (e.usage) bits.push(`${(e.usage.input ?? 0) + (e.usage.output ?? 0) + (e.usage.reasoning ?? 0)} tok`);
      if (e.changed?.length) bits.push(`changed ${e.changed.length} file(s)`);
      if (e.violations?.length) bits.push(`VIOLATIONS ${e.violations.join(", ")}`);
      if (e.providerError) bits.push(`PROVIDER ERROR ${e.providerError}`);
      const extra: string[] = [];
      if (o.detail && log) { try { extra.push(...summarizeEvents(readFileSync(resolve(runDir, log, "events.jsonl"), "utf8")).map((s) => `    · ${s}`)); } catch { /* no transcript */ } }
      if (log) extra.push(`    transcript: ${log}`);
      rows.push({ ts, text: bits.join(" · "), extra });
    } else {
      const keep = Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}=${typeof v === "string" ? v.slice(0, 100) : JSON.stringify(v).slice(0, 100)}`);
      rows.push({ ts, text: `${step}${keep.length ? " " + keep.join(" ") : ""}`, extra: [] });
    }
  }
  // agents whose step never finished (crash, kill, timeout): visible from their meta.json
  const ad = agentsDir(runDir);
  if (existsSync(ad)) for (const d of readdirSync(ad).sort()) {
    try {
      const m: AgentMeta = JSON.parse(readFileSync(resolve(ad, d, "meta.json"), "utf8"));
      if (m.status === "running") rows.push({ ts: m.startedAt, text: `#${m.seq} ${m.phase} ← ${m.agent} NEVER FINISHED (crash, kill or timeout)`, extra: [`    transcript: agents/${d}`] });
    } catch { /* no meta */ }
  }
  rows.sort((a, b) => a.ts.localeCompare(b.ts));
  for (const r of rows) { lines.push(`${t(r.ts)}  ${r.text}`, ...r.extra); }
  const res = (() => { try { return JSON.parse(readFileSync(resolve(runDir, "result.json"), "utf8")); } catch { return undefined; } })();
  if (res) lines.push("", `RESULT: ${res.status}${res.reason ? ` — ${res.reason}` : ""}`);
  else lines.push("", "RESULT: none yet (run in progress, stopped, or crashed)");
  return lines.join("\n");
}
