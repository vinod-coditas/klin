import { createServer } from "node:http";
import { connect } from "node:net";
import { readFileSync } from "node:fs";

// Egress allowlist proxy. Agent containers sit on a Docker --internal network with no route out; this proxy is the only
// way out and tunnels HTTPS CONNECT to allowlisted hosts only. Plain HTTP and everything else is refused. Every decision is logged.
// Runs inside a container (see sandbox.ts), so this file must stay dependency-free.

// "api.example.com" matches itself; ".example.com" matches the domain and any subdomain.
// "*" allows any host (HTTPS port 443 only; every connection is still logged). Opt-in through FACTORY_EGRESS_ALLOW=*, never the default.
export function allowed(host: string, list: string[]): boolean {
  if (list.includes("*")) return true;
  const h = host.toLowerCase().replace(/\.$/, "");
  return list.some((raw) => {
    const a = raw.toLowerCase();
    return a.startsWith(".") ? h === a.slice(1) || h.endsWith(a) : h === a;
  });
}

export function parseTarget(authority: string): { host: string; port: number } | undefined {
  const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(authority);
  if (!m) return undefined;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1], port } : undefined;
}

export function startProxy(port: number, list: string[], log: (e: Record<string, unknown>) => void = (e) => console.log(JSON.stringify(e))) {
  const srv = createServer((_req, res) => { // plain HTTP: never proxied
    log({ ts: new Date().toISOString(), decision: "deny", why: "plain http", url: _req.url });
    res.writeHead(403); res.end("egress: only allowlisted HTTPS hosts\n");
  });
  srv.on("clientError", (_e, sock) => { sock.destroy(); }); // a malformed or reset request must never take the proxy down
  srv.on("connect", (req, client, head) => {
    client.on("error", () => { /* a client that resets the connection (for example right after a 403) is normal; an unhandled 'error' would kill the proxy */ });
    const t = parseTarget(req.url ?? "");
    if (!t || t.port !== 443 || !allowed(t.host, list)) {
      log({ ts: new Date().toISOString(), decision: "deny", host: t?.host ?? req.url, port: t?.port });
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    log({ ts: new Date().toISOString(), decision: "allow", host: t.host });
    const up = connect(t.port, t.host, () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  srv.on("error", (e) => log({ ts: new Date().toISOString(), decision: "error", why: String(e.message).slice(0, 200) }));
  srv.listen(port, "0.0.0.0");
  return srv;
}

// Container entry: node egress.ts <port> <allowlist.json>
if (process.argv[1]?.endsWith("egress.ts") && process.argv[2]) {
  // egress.json plus FACTORY_EGRESS_ALLOW (comma or space separated host names; a leading dot also matches subdomains): the factory carries no company hosts.
  const extra = (process.env.FACTORY_EGRESS_ALLOW ?? "").split(/[\s,]+/).filter((h) => h === "*" || /^\.?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(h));
  const list: string[] = [...JSON.parse(readFileSync(process.argv[3], "utf8").replace(/^﻿/, "")).allow, ...extra];
  startProxy(Number(process.argv[2]), list);
  console.log(JSON.stringify({ listening: Number(process.argv[2]), allow: list }));
}
