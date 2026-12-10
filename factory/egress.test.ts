import { test } from "node:test";
import assert from "node:assert/strict";
import { allowed, parseTarget } from "./egress.ts";
import { dockerRun } from "./sandbox.ts";

test("egress allowlist: exact and subdomain rules, nothing else", () => {
  const list = ["api.example.com", ".opencode.ai"];
  assert.equal(allowed("api.example.com", list), true);
  assert.equal(allowed("API.Example.com.", list), true); // case and trailing dot
  assert.equal(allowed("evil.example.com", list), false); // exact entry does not cover siblings
  assert.equal(allowed("opencode.ai", list), true);
  assert.equal(allowed("x.y.opencode.ai", list), true);
  assert.equal(allowed("notopencode.ai", list), false); // suffix must be on a dot boundary
  assert.equal(allowed("opencode.ai.evil.com", list), false);
});

test("egress: only host:port authorities parse", () => {
  assert.deepEqual(parseTarget("opencode.ai:443"), { host: "opencode.ai", port: 443 });
  assert.equal(parseTarget("opencode.ai"), undefined);
  assert.equal(parseTarget("a b:443"), undefined);
  assert.equal(parseTarget("x:99999"), undefined);
});

// Live: runs real containers (Docker needed). Probes from inside the agent network.
const PROBE = `
const net = require("net");
const via = (host) => new Promise((r) => { const s = net.connect(3128, "factory-egress", () => s.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n"));
  s.once("data", (d) => { r(String(d).split("\\r\\n")[0]); s.destroy(); }); s.on("error", (e) => r("ERR " + e.code)); setTimeout(() => r("TIMEOUT"), 8000); });
const direct = (h, p) => new Promise((r) => { const s = net.connect({ host: h, port: p, timeout: 5000 }, () => { r("CONNECTED"); s.destroy(); });
  s.on("error", (e) => r("ERR " + e.code)); s.on("timeout", () => { r("TIMEOUT"); s.destroy(); }); });
(async () => console.log(JSON.stringify({ allowed: await via("opencode.ai"), denied: await via("example.com"), direct: await direct("1.1.1.1", 443) })))();
`;

test("egress live: allowlisted host tunnels, other host refused, direct route out does not exist", () => {
  const r = dockerRun({ dir: ".", entrypoint: "node", args: ["-e", PROBE], network: "proxy", timeoutMs: 60_000 });
  const o = JSON.parse(r.stdout.trim().split("\n").pop()!);
  assert.match(o.allowed, /200/);
  assert.match(o.denied, /403/);
  assert.notEqual(o.direct, "CONNECTED");
});

test("egress live: containers with network none cannot reach anything", () => {
  const r = dockerRun({ dir: ".", entrypoint: "node", args: ["-e", `require("net").connect({host:"1.1.1.1",port:443,timeout:4000},()=>console.log("CONNECTED")).on("error",e=>console.log("ERR "+e.code)).on("timeout",()=>console.log("TIMEOUT"))`], timeoutMs: 30_000 });
  assert.doesNotMatch(r.stdout, /CONNECTED/);
});
