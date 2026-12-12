import { createServer } from "node:http";
import { logsRoot } from "./logs.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listBacklog } from "./backlog.ts";

// Read-only monitor: the run folders (factory-logs/*) are the single source of truth, so the board cannot drift from reality.
export interface RunView {
  id: string; kind: string; column: "running" | "done" | "needs-human" | "escalated";
  status: string; reason?: string; seconds?: number; tokens: number; cost: number; sonar?: string;
  steps: Record<string, unknown>[];
}

const json = <T>(p: string): T | undefined => { try { return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")) as T; } catch { return undefined; } };

export function listRuns(root = logsRoot()): RunView[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
    const dir = resolve(root, d.name);
    const res = json<{ status: string; reason?: string; seconds?: number; sonar?: string; usage?: { input: number; output: number; reasoning: number; cost: number } }>(resolve(dir, "result.json"));
    const steps = existsSync(resolve(dir, "audit.jsonl"))
      ? readFileSync(resolve(dir, "audit.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
      : [];
    const u = res?.usage;
    const status = res?.status ?? "running";
    const column: RunView["column"] = !res ? "running" : status === "fixed" || status === "done" ? "done" : status === "needs-human" ? "needs-human" : "escalated";
    return {
      id: d.name, kind: d.name.split("-")[0], column, status, reason: res?.reason, seconds: res?.seconds, sonar: res?.sonar,
      tokens: u ? u.input + u.output + u.reasoning : steps.reduce((n, s) => n + ((s.usage?.input ?? 0) + (s.usage?.output ?? 0) + (s.usage?.reasoning ?? 0)), 0),
      cost: u?.cost ?? 0, steps,
    };
  }).sort((a, b) => b.id.localeCompare(a.id)); // ids end in a timestamp, newest first
}

const PAGE = `<!doctype html><meta charset=utf-8><title>Software Factory</title>
<style>body{font:14px system-ui;margin:0;background:#f4f5f7;color:#1d2433}header{padding:12px 20px;background:#1d2433;color:#fff;display:flex;gap:16px;align-items:baseline}
header b{font-size:16px}.board{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;padding:16px}.col{background:#e6e8ec;border-radius:8px;padding:8px;min-height:200px}
.col h3{margin:4px 6px 8px;font-size:12px;text-transform:uppercase;letter-spacing:.05em}.card{background:#fff;border-radius:6px;padding:8px 10px;margin-bottom:8px;cursor:pointer;box-shadow:0 1px 2px #0002}
.card small{color:#667}.card.sel{outline:2px solid #3b6ef5}.tag{font-size:11px;padding:1px 6px;border-radius:10px;background:#dde3f5;margin-right:4px}
#modal{position:fixed;inset:0;background:#0007;display:flex;align-items:center;justify-content:center;z-index:10}#modal[hidden]{display:none}
#detail{background:#fff;border-radius:10px;padding:14px 20px;width:min(900px,92vw);max-height:85vh;overflow:auto;position:relative}
#detail h3{margin-top:0;padding-right:32px}.x{position:absolute;top:8px;right:12px;border:0;background:none;font-size:22px;cursor:pointer;color:#667}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:4px 8px;border-bottom:1px solid #eee;vertical-align:top;font-size:13px}
.bad{color:#b3261e}.ok{color:#1b7f3b}code{background:#f0f1f4;padding:0 3px}</style>
<header><b>Software Factory</b><span id=sum></span></header><div class=board id=board></div><div id=modal hidden onclick="if(event.target==this)closeM()"><div id=detail></div></div>
<script>
let runs=[],backlog=[],sel=null;const COLS=[["running","Running"],["done","Done"],["needs-human","Needs human"],["escalated","Escalated"]];
const esc=s=>String(s??"").replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]));
function draw(){
 document.getElementById("sum").textContent=runs.length+" runs, "+runs.reduce((n,r)=>n+r.tokens,0).toLocaleString()+" tokens, $"+runs.reduce((n,r)=>n+r.cost,0).toFixed(4);
 document.getElementById("board").innerHTML='<div class=col><h3>Backlog ('+backlog.length+')</h3>'+backlog.map(b=>'<div class=card><span class=tag>'+esc(b.type)+' '+esc(b.size)+'</span>'+esc(b.title)+(b.needsHuman?'<br><small class=bad>router unsure: a human picks the workflow</small>':'')+'</div>').join("")+'</div>'+COLS.map(([k,t])=>'<div class=col><h3>'+t+' ('+runs.filter(r=>r.column==k).length+')</h3>'+runs.filter(r=>r.column==k).map(r=>
  '<div class="card'+(r.id==sel?' sel':'')+'" onclick="sel=\\''+r.id+'\\';draw()"><span class=tag>'+esc(r.kind)+'</span>'+esc(r.id.split("-").pop())+'<br><small>'+r.tokens.toLocaleString()+' tokens'+(r.seconds?' · '+r.seconds.toFixed(0)+'s':'')+(r.sonar?' · sonar '+r.sonar:'')+'</small>'+(r.reason?'<br><small class=bad>'+esc(r.reason.slice(0,90))+'</small>':'')+'</div>').join("")+'</div>').join("");
 const r=runs.find(x=>x.id==sel);const m=document.getElementById("modal"),d=document.getElementById("detail");
 if(!r){m.hidden=true;return}
 const top=d.scrollTop;m.hidden=false;
 d.innerHTML='<button class=x onclick="closeM()" title=Close>&times;</button><h3>'+esc(r.id)+' — '+esc(r.status)+'</h3>'+(r.reason?'<p class=bad>'+esc(r.reason)+'</p>':'')+
  '<table><tr><th>time</th><th>step</th><th>agent</th><th>tokens</th><th>detail</th></tr>'+r.steps.map(s=>{const u=s.usage||{};const bad=(s.violations||[]).length||s.providerError||s.invalid;
  const d=s.providerError||(s.violations&&s.violations.length?'violations: '+s.violations.join(", "):'')||(s.changed&&s.changed.length?'changed: '+s.changed.join(", "):'')||(s.failingTest?'failing test: '+s.failingTest:'')||(s.confirmed?'confirmed: '+s.confirmed:'')||(s.ok!==undefined?(s.ok?'regression gate OK':'regression gate BLOCKED'):'')||(s.skipped?'skipped: '+s.skipped:'')||(s.unit?s.step+' '+s.unit:'');
  return '<tr><td>'+esc((s.ts||"").slice(11,19))+'</td><td>'+esc(s.step)+'</td><td>'+esc(s.agent||"")+'</td><td>'+((u.input||0)+(u.output||0)+(u.reasoning||0)||"")+'</td><td class='+(bad?'bad':'')+'>'+esc(d)+'</td></tr>'}).join("")+'</table>';
 d.scrollTop=top; // keep the scroll position across the 3s refresh
}
function closeM(){sel=null;draw()}
document.addEventListener("keydown",e=>{if(e.key=="Escape")closeM()});
async function poll(){try{runs=await (await fetch("/api/runs")).json();backlog=await (await fetch("/api/backlog")).json();draw()}catch(e){}}poll();setInterval(poll,3000);
</script>`;

export function startUi(port = 4173, root = logsRoot()) {
  const srv = createServer((req, res) => {
    if (req.url?.startsWith("/api/backlog")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(listBacklog("backlog", root))); return; }
    if (req.url?.startsWith("/api/runs")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(listRuns(root))); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(PAGE);
  });
  srv.listen(port, "127.0.0.1"); // local only
  return srv;
}
