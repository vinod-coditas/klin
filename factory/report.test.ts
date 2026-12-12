import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_STEPS, STAGES, stageFor } from "./stages.ts";
import { readRun } from "./reportstate.ts";
import { endpointOf, Reporter } from "./reporter.ts";

const here = dirname(fileURLToPath(import.meta.url));

// Every step name the workflows use must have a home in the stage map, or the big screen would stop moving for it.
test("stage map: every step the workflows log or run is known", () => {
  const names = new Set<string>();
  for (const f of readdirSync(here).filter((x) => x.endsWith(".ts") && !x.endsWith(".test.ts"))) {
    const src = readFileSync(resolve(here, f), "utf8");
    for (const m of src.matchAll(/\bstep: "([\w-]+)"/g)) names.add(m[1]);
    for (const m of src.matchAll(/\bstep\(c, [a-z]+, "([\w-]+)"/g)) names.add(m[1]);
    for (const m of src.matchAll(/\bstep\(c, "([\w-]+)", "(?:tester|planner|scout|coder|reviewer|spec)"/g)) names.add(m[1]);
    for (const m of src.matchAll(/\bstep\(c, "(?:feature|fix|chore|new-project|ask)", "([\w-]+)"/g)) names.add(m[1]);
  }
  assert.ok(names.size > 30, `the scan found only ${names.size} step names: has a logging call changed shape?`);
  const unknown = [...names].filter((n) => !KNOWN_STEPS.has(n));
  assert.deepEqual(unknown, [], `add these to factory/stages.ts: ${unknown.join(", ")}`);
});

test("stage map: a unit's commit is not 'ship' until the review has happened; checks never move the stage", () => {
  assert.equal(stageFor("commit", "build", false), "build");
  assert.equal(stageFor("commit", "review", true), "ship");
  assert.equal(stageFor("checks", "build", false), "build");
  assert.equal(stageFor("checks", "verify", false), "verify");
  assert.equal(stageFor("reproduce", undefined, false), "test-first");
  assert.equal(stageFor("not-a-step", "plan", false), "plan");
  assert.equal(stageFor("change-applied", "build", false), "plan");
  assert.ok(STAGES.length <= 20 && STAGES.every((s) => s.length <= 30));
});

const tmp = () => mkdtempSync(resolve(tmpdir(), "report-"));
const rows = (...r: Record<string, unknown>[]) => r.map((x) => JSON.stringify({ ts: "2026-12-12T10:00:00Z", actor: "orchestrator", ...x })).join("\n") + "\n";
function makeRun(root: string, name: string, audit: string, meta: Record<string, unknown> = {}): string {
  const d = resolve(root, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(resolve(d, "run.json"), JSON.stringify({ kind: name.split("-")[0], src: "x", task: { title: "Add costs page", source: { repo: "https://github.com/acme/app" } }, ...meta }));
  writeFileSync(resolve(d, "audit.jsonl"), audit);
  return d;
}
const FEATURE_SO_FAR = rows(
  { step: "router" }, { step: "baseline", passed: 12, failed: [] },
  { step: "agent-start", phase: "spec", agent: "spec", model: "m1" },
  { step: "spec", agent: "spec", model: "m1", usage: { input: 100, output: 20, reasoning: 5, cacheRead: 10, steps: 2 } },
  { step: "approve-spec", approved: true, mode: "human" }, { step: "plan", units: ["u1", "u2"] },
  { step: "agent-start", phase: "unit-test", agent: "tester", model: "m1" }, { step: "red", unit: "u1" },
  { step: "agent-start", phase: "unit-code", agent: "coder", model: "m1" }, { step: "green", unit: "u1", passed: 15 }, { step: "commit", sha: "abc" },
);

test("reader: stage, units, tokens, tests, human answers and commits come from the run folder", () => {
  const root = tmp();
  const d = makeRun(root, "feature-1765540800000", FEATURE_SO_FAR);
  const v = readRun(d)!;
  assert.equal(v.kind, "feature");
  assert.equal(v.stage, "build"); // the commit after unit u1 did not move it to "ship"
  assert.deepEqual(v.units, { total: 2, done: 1 });
  assert.equal(v.humans, 1);
  assert.deepEqual(v.tests, { passed: 15, failed: 0 });
  assert.deepEqual(v.usage.m1, { input: 100, output: 25, cacheRead: 10, calls: 2 });
  assert.equal(v.commits, 1);
  assert.equal(v.repo, "https://github.com/acme/app");
  assert.equal(v.outcome, undefined);
  appendFileSync(resolve(d, "audit.jsonl"), rows({ step: "final-gate", failed: [], broke: [] }, { step: "review", round: 1, blocking: 0 }, { step: "commit", sha: "def" }));
  assert.equal(readRun(d)!.stage, "ship");
});

test("reader: a finished run is finished only until it is worked on again (resume)", () => {
  const d = makeRun(tmp(), "feature-1765540800000", FEATURE_SO_FAR);
  const t = Date.now() / 1000;
  writeFileSync(resolve(d, "result.json"), JSON.stringify({ status: "done" }));
  utimesSync(resolve(d, "audit.jsonl"), t - 10, t - 10);
  utimesSync(resolve(d, "result.json"), t, t);
  assert.equal(readRun(d)!.outcome, "done");
  utimesSync(resolve(d, "audit.jsonl"), t + 5, t + 5); // a resume wrote more audit rows after the old result
  assert.equal(readRun(d)!.outcome, undefined);
  writeFileSync(resolve(d, "result.json"), JSON.stringify({ status: "needs-human", reason: "approve the plan" }));
  utimesSync(resolve(d, "result.json"), t + 9, t + 9);
  assert.equal(readRun(d)!.outcome, "needs-human");
});

interface Hit { auth?: string; body: Record<string, any> }
async function fakeServer(): Promise<{ server: Server; url: string; hits: Hit[]; stages: string[] }> {
  const hits: Hit[] = []; const state = { stages: [] as string[] };
  const server = createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      hits.push({ auth: req.headers.authorization, body });
      if (body.type === "pipeline") state.stages = body.stages;
      const bad = body.stage && !state.stages.includes(String(body.stage).toLowerCase());
      res.writeHead(bad ? 400 : 202, { "content-type": "application/json" });
      res.end(JSON.stringify(bad ? { problems: [`stage ${body.stage} is not in your stages`] } : { ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}`, hits, get stages() { return state.stages; } };
}

test("reporter: pipeline first, heartbeat on change and every minute, done only after the grace period; token stays out of the trail", async () => {
  const fs = await fakeServer();
  try {
    const root = tmp();
    const since = Date.now() - 1000;
    const d = makeRun(root, `feature-${Date.now()}`, FEATURE_SO_FAR);
    const clock = { t: Date.now() };
    const rep = new Reporter({ url: fs.url, token: "tok-secret-123", root, since, graceMs: 1000, now: () => clock.t });

    await rep.tick();
    assert.equal(fs.hits[0].body.type, "pipeline");
    assert.deepEqual(fs.hits[0].body.stages, [...STAGES]);
    assert.equal(fs.hits[0].auth, "Bearer tok-secret-123");
    const hb = fs.hits[1].body;
    assert.equal(hb.type, "heartbeat"); assert.equal(hb.stage, "build"); assert.equal(hb.status, "working");
    assert.deepEqual(hb.progress, { done: 1, total: 2 });
    assert.deepEqual(hb.tests, { passed: 15, failed: 0 });
    assert.equal(hb.human_interventions, 1); assert.equal(hb.agents_active, 0);
    assert.deepEqual(hb.links, { repo: "https://github.com/acme/app" });
    assert.deepEqual(hb.usage.by_model, [{ model: "m1", input_tokens: 100, output_tokens: 25, cache_read_tokens: 10 }]);
    assert.ok(String(hb.now).length <= 200 && String(hb.now).startsWith("feature"));

    await rep.tick(); // nothing changed, a minute has not passed
    assert.equal(fs.hits.length, 2);
    clock.t += 61_000;
    await rep.tick();
    assert.equal(fs.hits.length, 3); assert.equal(fs.hits[2].body.type, "heartbeat");

    appendFileSync(resolve(d, "audit.jsonl"), rows({ step: "final-gate", failed: [], broke: [] }, { step: "agent-start", phase: "review", agent: "reviewer", model: "m1" }));
    await rep.tick(); // a stage change goes out at once
    assert.equal(fs.hits.length, 4); assert.equal(fs.hits[3].body.stage, "review");

    writeFileSync(resolve(d, "result.json"), JSON.stringify({ status: "done" }));
    clock.t = Date.now(); // the clock had been pushed ahead; the result file's own time is real
    await rep.tick(); // finished, but the grace period has not passed: still working, no done yet
    assert.ok(!fs.hits.some((h) => h.body.type === "done"));
    clock.t += 5_000;
    await rep.tick();
    const last = fs.hits[fs.hits.length - 1].body;
    assert.equal(last.type, "done"); assert.match(last.message, /feature finished/);
    await rep.tick(); // after done the tile keeps getting heartbeats that say done, but done itself is sent once per finished run
    assert.equal(fs.hits.filter((h) => h.body.type === "done").length, 1);
    assert.equal(fs.hits[fs.hits.length - 1].body.status, "done");

    assert.ok(fs.hits.every((h) => h.body.stage === undefined || (STAGES as readonly string[]).includes(h.body.stage)));
    const trail = readFileSync(resolve(root, "reporter.jsonl"), "utf8");
    assert.ok(trail.includes('"pipeline"') && trail.includes("202"));
    assert.ok(!trail.includes("tok-secret-123"));
  } finally { fs.server.close(); }
});

test("reporter: a run that needs a person is reported as waiting_on_human, never as done", async () => {
  const fs = await fakeServer();
  try {
    const root = tmp();
    const d = makeRun(root, `fix-${Date.now()}`, rows({ step: "baseline", passed: 3, failed: [] }));
    writeFileSync(resolve(d, "result.json"), JSON.stringify({ status: "needs-human", reason: "approve the push" }));
    const clock = { t: Date.now() + 10 * 60_000 };
    const rep = new Reporter({ url: fs.url, token: "t", root, since: Date.now() - 1000, graceMs: 1, now: () => clock.t });
    await rep.tick();
    const beat = fs.hits.find((h) => h.body.type === "heartbeat")!.body;
    assert.equal(beat.status, "waiting_on_human"); assert.match(beat.now, /needs a person/);
    assert.ok(!fs.hits.some((h) => h.body.type === "done"));
  } finally { fs.server.close(); }
});

test("reporter: an unreachable server never throws and the pipeline is retried", async () => {
  const root = tmp();
  makeRun(root, `feature-${Date.now()}`, FEATURE_SO_FAR);
  const clock = { t: Date.now() };
  const rep = new Reporter({ url: "http://127.0.0.1:1", token: "t", root, since: Date.now() - 1000, now: () => clock.t });
  await rep.tick();
  assert.equal(rep.pipelineOk, false);
  clock.t += 11_000;
  await rep.tick(); // tries again, still no throw
  assert.equal(rep.pipelineOk, false);
  assert.ok(readFileSync(resolve(root, "reporter.jsonl"), "utf8").includes('"error"'));
});

test("reporter: options passed as undefined keep their defaults (the CLI does this), so the minute heartbeat and the done grace still work", async () => {
  const fs = await fakeServer();
  try {
    const clock = { t: Date.now() };
    const rep = new Reporter({ url: fs.url, token: "t", root: tmp(), since: Date.now(), intervalMs: undefined, graceMs: undefined, idleExitMs: undefined, now: () => clock.t });
    assert.equal(rep.o.intervalMs, 60_000); assert.equal(rep.o.graceMs, 90_000); assert.equal(rep.o.tickMs, 2_000);
    await rep.tick();
    const n = fs.hits.length;
    clock.t += 61_000;
    await rep.tick();
    assert.equal(fs.hits.length, n + 1); // a heartbeat a minute later, with nothing changed
  } finally { fs.server.close(); }
});

test("reporter: stop() is safe when its stop hook calls stop() again (Ctrl+C used to overflow the stack)", () => {
  const rep = new Reporter({ url: "http://127.0.0.1:1", token: "t", root: tmp(), since: Date.now() });
  let calls = 0;
  rep.onStop = () => { calls++; rep.stop(); };
  rep.stop();
  assert.equal(calls, 1);
});

test("reporter: no run yet still reports (the tile must not go quiet), and endpoint urls are normalised", async () => {
  const fs = await fakeServer();
  try {
    const rep = new Reporter({ url: fs.url, token: "t", root: tmp(), since: Date.now() });
    await rep.tick();
    assert.equal(fs.hits[1].body.status, "working"); assert.equal(fs.hits[1].body.stage, "understand");
    assert.match(fs.hits[1].body.now, /waiting for a run/);
  } finally { fs.server.close(); }
  assert.equal(endpointOf("http://h:8787"), "http://h:8787/v1/events");
  assert.equal(endpointOf("http://h:8787/v1/events"), "http://h:8787/v1/events");
});
