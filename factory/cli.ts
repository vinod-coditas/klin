import { resolve } from "node:path";
import { autoPushOn } from "./gitops.ts";
// Secrets and settings (FACTORY_LLM_API_KEY, FACTORY_GIT_TOKEN, FACTORY_REPORT_URL, FACTORY_REPORT_TOKEN, ...) may live in a .env file at the factory root.
// It is gitignored, and a variable already set in the shell wins over the file.
try { process.loadEnvFile(new URL("../.env", import.meta.url)); } catch { /* no .env file: the shell environment is used */ }
const [cmd, arg] = process.argv.slice(2);
// --commit: the factory commits each finished unit (and the fix) in the run's repo, as itself. --push: also push to origin (asks first; --auto skips the question). --branch=<name>: target branch, default the repo's current one.
const gitFlags = (): { commit?: boolean; push?: boolean; branch?: string } | undefined => {
  const push = process.argv.includes("--push") || (cmd !== "new-project" && autoPushOn()), commit = push || process.argv.includes("--commit");
  const branch = process.argv.find((a) => a.startsWith("--branch="))?.slice(9);
  return commit ? { commit, push, branch } : undefined;
};
// Commands that call the model need its key now, not after a clone and an install.
if (["run", "fix", "feature", "chore", "new-project", "ask", "resume"].includes(cmd ?? "") || (cmd === "backlog" && arg === "run")) {
  const { missingKeys, missingKeysMessage } = await import("./models.ts");
  const miss = missingKeys();
  if (miss.length) { console.error(missingKeysMessage(miss)); process.exit(2); }
}
if (cmd === "doctor") process.exit((await import("./doctor.ts")).runDoctor(process.argv.includes("--models")));
if (cmd === "baseline" && arg) {
  const { baseline } = await import("./tests.ts");
  console.log(JSON.stringify(baseline(arg), null, 2));
  process.exit(0);
}
if (cmd === "fix" && arg) {
  const { runFix } = await import("./fixflow.ts");
  const task = JSON.parse((await import("node:fs")).readFileSync(`${arg}/task.json`, "utf8"));
  const r = await runFix({ src: arg, task, auto: process.argv.includes("--auto"), git: gitFlags() });
  console.log(JSON.stringify({ ...r, hypotheses: r.hypotheses.map((h) => `${h.id} ${h.status}: ${h.cause}`) }, null, 2));
  if (r.workDir) (await import("./pr.ts")).buildPr(r.runDir); // pr.md next to the audit log
  process.exit(r.status === "fixed" ? 0 : 1);
}
if (cmd === "run") { // free text in, verified change out: "Fix X in https://github.com/org/repo". Clones (or updates) the repo, picks the workflow, commits per unit; --push asks before pushing.
  const fs = await import("node:fs");
  const file = process.argv.find((a) => a.startsWith("--file="))?.slice(7);
  const text = file ? fs.readFileSync(file, "utf8") : process.argv.slice(3).filter((a) => !a.startsWith("--")).join(" ");
  (await import("./reporter.ts")).spawnReporter([`--since=${Date.now() - 1000}`]); // Factory Floor status, only when FACTORY_REPORT_URL and FACTORY_REPORT_TOKEN are set
  const { runRequest, isDone } = await import("./intake.ts");
  const g = await import("./gitops.ts"), ff = await import("./featureflow.ts"), fx = await import("./fixflow.ts");
  const out = await runRequest(text, { auto: process.argv.includes("--auto"), push: process.argv.includes("--push") || autoPushOn(), explicitPush: process.argv.includes("--push"), branch: process.argv.find((a) => a.startsWith("--branch="))?.slice(9) }, {
    clone: (u) => g.cloneRepo(u),
    flows: {
      fix: (o) => fx.runFix({ src: o.src, task: o.task, auto: o.auto, git: o.git }),
      feature: (o) => ff.runFeature({ src: o.src, task: o.task, auto: o.auto, git: o.git }),
      chore: (o) => ff.runChore({ src: o.src, task: o.task, auto: o.auto, git: o.git }),
      "new-project": (o) => ff.runNewProject({ task: o.task, auto: o.auto, git: o.git }),
    },
  });
  console.log(JSON.stringify(out, null, 2));
  if (out.workDir) (await import("./pr.ts")).buildPr(out.runDir!);
  process.exit(isDone(out) ? 0 : 1);
}
if (cmd === "report") { // report [--run=<runDir>] [--since=<ms>] [--exit-after-done] [--dry-run]: send status to Factory Floor (see factory/AGENTS.md)
  await (await import("./reporter.ts")).runReporterCli(process.argv.slice(3));
}
if (cmd === "log" && arg) { // what the factory did in a run, in time order; --detail adds each agent's tool calls
  const { timeline } = await import("./logs.ts");
  console.log(timeline(arg, { detail: process.argv.includes("--detail") }));
  process.exit(0);
}
if (cmd === "watch" && arg) { // follow a run live from a second terminal: every audit event as it happens, until the run writes result.json (Ctrl+C to leave)
  const { auditLine } = await import("./logs.ts");
  const { existsSync, readFileSync } = await import("node:fs");
  const file = resolve(arg, "audit.jsonl"), done = resolve(arg, "result.json");
  let seen = 0;
  for (;;) {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : [];
    for (const l of lines.slice(seen)) { try { console.log(auditLine(JSON.parse(l))); } catch { /* partial line: read again next time */ break; } seen++; }
    if (existsSync(done) && seen >= lines.length) { console.log("-- run finished: " + (JSON.parse(readFileSync(done, "utf8")).status ?? "")); process.exit(0); }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
if (cmd === "clone" && arg) { // clone (or fast-forward) a private repo into git-repos/<name>; credentials come from your git setup, never from the URL
  const { cloneRepo, GitError } = await import("./gitops.ts");
  try {
    const r = cloneRepo(arg, process.argv.find((a) => a.startsWith("--into="))?.slice(7));
    console.log(`${r.action} ${r.dir}\nnext: put a task.json in it, then  factory feature ${r.dir} --push`);
    process.exit(0);
  } catch (e) { if (e instanceof GitError) { console.error(e.message); process.exit(1); } throw e; }
}
if (cmd === "push" && arg) { // push the commits of a finished run (it was made with --commit, or its push was declined or failed)
  const { pushRun } = await import("./gitops.ts");
  const r = await pushRun(arg, process.argv.includes("--auto"), process.argv.find((a) => a.startsWith("--branch="))?.slice(9));
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.pushed || (!r.stop) ? 0 : 1);
}
if (cmd === "sonar-check" && arg) {
  const s = await import("./sonar.ts");
  if (!(await s.sonarUp())) { console.error("SonarQube is not UP at 127.0.0.1:9000"); process.exit(1); }
  const cfg = await s.setup();
  const found = await s.analyze(arg, `check-${Date.now()}`, cfg);
  console.log(JSON.stringify(found, null, 2));
  process.exit(0);
}
if (cmd === "sonar-selftest") {
  const { sonarGateSelftest } = await import("./selftest.ts");
  const r = await sonarGateSelftest();
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.cleanOk && r.sloppyBlocked ? 0 : 1);
}
if (cmd === "feature" && arg) {
  const { runFeature } = await import("./featureflow.ts");
  const task = JSON.parse((await import("node:fs")).readFileSync(`${arg}/task.json`, "utf8"));
  const r = await runFeature({ src: arg, task, auto: process.argv.includes("--auto"), git: gitFlags() });
  console.log(JSON.stringify({ ...r, units: r.units.map((u) => `${u.id} ${u.status ?? "pending"}: ${u.title}`) }, null, 2));
  if (r.workDir) (await import("./pr.ts")).buildPr(r.runDir); // pr.md next to the audit log
  process.exit(r.status === "done" ? 0 : 1);
}
if (cmd === "ask" && arg) { // ask <repo> "question": read-only answer on a throwaway copy, audited like any run
  const question = process.argv.slice(4).filter((a) => !a.startsWith("--")).join(" ").trim();
  if (!question) { console.error('usage: ask <repoDir> "your question"'); process.exit(2); }
  const r = await (await import("./askflow.ts")).runAsk({ src: arg, question });
  console.log(r.status === "answered" ? r.answer : `escalated: ${r.reason}`);
  console.error(`run: ${r.runDir}`);
  process.exit(r.status === "answered" ? 0 : 1);
}
if (cmd === "backlog") {
  const b = await import("./backlog.ts");
  const flag = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  if (arg === "add") { console.log(b.addTask({ title: process.argv[4], body: flag("body"), src: flag("src") })); process.exit(0); }
  if (arg === "list") { for (const i of b.listBacklog()) console.log(`${i.id}  [${i.type} ${i.size}]  ${i.title}`); process.exit(0); }
  if (arg === "run" && process.argv[4]) { const r = await b.runBacklogItem(process.argv[4], process.argv.includes("--auto")); console.log(JSON.stringify({ status: r.status, reason: r.reason, runDir: r.runDir }, null, 2)); process.exit(r.status === "done" || r.status === "fixed" ? 0 : 1); }
  console.error("usage: backlog add <title> [--body=..] [--src=<repo dir>] | list | run <id> [--auto]"); process.exit(2);
}
if (cmd === "eval-review") {
  const { reviewEval } = await import("./revieweval.ts");
  const model = process.argv.find((a) => a.startsWith("--model="))?.slice(8);
  const r = reviewEval({ model });
  const fs = await import("node:fs");
  fs.mkdirSync("evals/results", { recursive: true });
  if (!r.inconclusive) fs.writeFileSync(`evals/results/review-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, JSON.stringify(r, null, 2));
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.inconclusive ? 3 : r.falsePositives || r.results.some((x) => !x.pass) ? 1 : 0);
}
if (cmd === "amend" && arg) { // amend <runDir> "change request" [--now]: send a change to a run from another terminal
  const fs = await import("node:fs");
  const inbox = await import("./inbox.ts");
  const text = process.argv.slice(4).filter((x) => !x.startsWith("--")).join(" ").trim();
  const now = process.argv.includes("--now");
  if (!text) { console.error('usage: amend <runDir> <change request> [--now]'); process.exit(2); }
  let meta: { kind: string };
  try { meta = JSON.parse(fs.readFileSync(`${arg}/run.json`, "utf8")); } catch { console.error(`not a run folder: ${arg}`); process.exit(1); }
  if (!["feature", "new-project", "chore"].includes(meta.kind)) { console.error(`${meta.kind} runs cannot take change requests; start a new run`); process.exit(1); }
  try { if (JSON.parse(fs.readFileSync(`${arg}/result.json`, "utf8")).status === "done") { console.error("this run already finished; start a new run for the change"); process.exit(1); } } catch { /* no result yet: still running or stopped */ }
  const ch = inbox.postChange(arg, text, now);
  console.log(`queued ${ch.id} in ${arg}\\inbox`);
  if (now) {
    const n = inbox.killRunContainers(arg);
    if (n) console.log(`stopped ${n} running container(s): the run rolls that step back and takes the change at once`);
    else { inbox.clearUrgent(arg); console.log("nothing was running right now: the change is looked at at the next checkpoint"); }
  } else console.log("It is looked at between units and before the final gate. If the run is stopped, 'factory resume' picks it up.");
  process.exit(0);
}
if (cmd === "resume" && arg) { // continue a feature, chore or new-project run that stopped (provider outage, quota, crash)
  const fs = await import("node:fs");
  const meta = JSON.parse(fs.readFileSync(`${arg}/run.json`, "utf8"));
  (await import("./reporter.ts")).spawnReporter([`--run=${arg}`]);
  const flow = await import("./featureflow.ts");
  const o = { src: meta.src, task: meta.task, resume: arg, auto: process.argv.includes("--auto"), git: gitFlags() ?? meta.git }; // a resumed run keeps the git options it started with
  const r = await (meta.kind === "chore" ? flow.runChore(o) : meta.kind === "new-project" ? flow.runNewProject(o) : meta.kind === "feature" ? flow.runFeature(o) : Promise.reject(new Error(`resume is not supported for ${meta.kind} runs; start a new run`)));
  console.log(JSON.stringify({ status: r.status, reason: r.reason, runDir: r.runDir }, null, 2));
  if (r.workDir) (await import("./pr.ts")).buildPr(r.runDir);
  process.exit(r.status === "done" ? 0 : 1);
}
if (cmd === "chore" && arg) {
  const { runChore } = await import("./featureflow.ts");
  const task = JSON.parse((await import("node:fs")).readFileSync(`${arg}/task.json`, "utf8"));
  const r = await runChore({ src: arg, task, auto: process.argv.includes("--auto"), git: gitFlags() });
  console.log(JSON.stringify(r, null, 2));
  if (r.workDir) (await import("./pr.ts")).buildPr(r.runDir);
  process.exit(r.status === "done" ? 0 : 1);
}
if (cmd === "new-project" && arg) { // arg: a folder holding task.json; the project is built on a copy of templates/node-ts
  const { runNewProject } = await import("./featureflow.ts");
  const task = JSON.parse((await import("node:fs")).readFileSync(`${arg}/task.json`, "utf8"));
  const r = await runNewProject({ task, auto: process.argv.includes("--auto"), git: gitFlags() });
  console.log(JSON.stringify({ ...r, units: r.units.map((u) => `${u.id} ${u.status ?? "pending"}: ${u.title}`) }, null, 2));
  if (r.workDir) (await import("./pr.ts")).buildPr(r.runDir);
  process.exit(r.status === "done" ? 0 : 1);
}
if (cmd === "practices" && arg) {
  const { adopt } = await import("./practices.ts");
  const r = await adopt(arg, { auto: process.argv.includes("--auto") });
  console.log(`adopted ${r.adopted.length + r.confirmed.length} rule(s) (${r.confirmed.length} confirmed by a human); ${r.unconfirmed.length} doubtful left unconfirmed (${r.asked}); stored in ${r.file}`);
  for (const c of [...r.adopted, ...r.confirmed]) console.log(`  + ${c.rule} (${c.n}/${c.of})`);
  for (const c of r.unconfirmed) console.log(`  ? ${c.rule} (${c.n}/${c.of}, not adopted)`);
  process.exit(0);
}
if (cmd === "kb" && arg) {
  console.log((await import("./codekb.ts")).buildKb(arg, 12000));
  process.exit(0);
}
if (cmd === "profile" && arg) {
  console.log((await import("./scout.ts")).profile(arg));
  process.exit(0);
}
if (cmd === "eval-router") {
  const { routerEval } = await import("./routereval.ts");
  const { routeTask } = await import("./classify.ts");
  const useModel = process.argv.includes("--llm"); // rules first, cheap model for unclear tasks (needs a reachable model)
  const file = arg && !arg.startsWith("--") ? arg : undefined; // default: evals/router/tasks.json
  const models = useModel ? (await import("./models.ts")).loadModels() : undefined;
  const r = routerEval(file, useModel ? (t) => routeTask(t, models!) : undefined);
  console.log(`router: ${r.correct}/${r.total} correct, ${r.confidentWrong} confidently wrong, ${r.wrong.length - r.confidentWrong} sent to a human instead`);
  for (const w of r.wrong) console.log(`  expected ${w.expect}, got ${w.got}: ${w.title}  [${w.reasons.join(", ")}]`);
  process.exit(0);
}
if (cmd === "pr" && arg) {
  const { buildPr } = await import("./pr.ts");
  console.log(buildPr(arg));
  process.exit(0);
}
if (cmd === "apply" && arg && process.argv[4]) {
  const { applyRun } = await import("./apply.ts");
  try {
    const r = applyRun(arg, process.argv[4]);
    console.log(`applied ${r.files} file(s) on branch ${r.branch} in ${process.argv[4]}; review with git diff, commit when happy`);
    process.exit(0);
  } catch (e) { console.error(`apply refused: ${(e as Error).message}`); process.exit(1); }
}
if (cmd === "build-adapters") {
  const { writeAdapters } = await import("./adapters.ts");
  console.log(writeAdapters().join("\n"));
  process.exit(0);
}
if (cmd === "lint-harness") {
  const { lintHarness } = await import("./adapters.ts");
  const bad = lintHarness();
  console.log(bad.length ? bad.map((b) => `FAIL ${b}`).join("\n") : "harness ok");
  process.exit(bad.length ? 1 : 0);
}
if (cmd === "ui") {
  const { startUi } = await import("./ui.ts");
  const port = Number(arg) || 4173;
  startUi(port);
  console.log(`factory board: http://127.0.0.1:${port}`);
  await new Promise(() => {}); // keep serving until Ctrl+C
}
if (cmd === "eval") {
  const { evalAll, table } = await import("./evalrun.ts");
  const scores = await evalAll("evals/fixtures", arg);
  console.log(table(scores));
  process.exit(scores.every((s) => s.pass) ? 0 : scores.some((s) => !s.pass && !s.inconclusive) ? 1 : 3); // 3 = only provider-inconclusive
}
console.error("usage: factory <doctor | run <problem + repo url> [--auto] [--push|--no-push] [--branch=<b>] | log <runDir> [--detail] | watch <runDir> | clone <url> [--into=<dir>] | push <runDir> | report [--run=<runDir>] [--dry-run] | ask <dir> <question> | amend <runDir> <change> [--now] | fix <dir> | feature <dir> [--auto] [--commit|--push] [--branch=<b>] | chore <dir> | new-project <dir> | backlog | kb <dir> | practices <dir> | apply <runDir> <repoDir> | resume <runDir> | ui [port] | eval [fixtureName]>");
process.exit(2);
