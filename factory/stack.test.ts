import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { loadStack, stackFindings } from "./stack.ts";

test("stack standards: a change may not introduce a forbidden auth or UI library; old code is not blamed", () => {
  rmSync(".factory/test-stack", { recursive: true, force: true });
  const src = ".factory/test-stack/src", work = ".factory/test-stack/work";
  mkdirSync(`${src}/src`, { recursive: true });
  writeFileSync(`${src}/package.json`, JSON.stringify({ dependencies: { react: "1", "@mui/material": "5" } }));
  writeFileSync(`${src}/src/old.tsx`, 'import { Button } from "@mui/material";\nexport const a = Button;\n'); // pre-existing brownfield code
  cpSync(src, work, { recursive: true });
  const rules = loadStack();
  assert.ok(rules.some((r) => r.id === "AUTH-1") && rules.some((r) => r.id === "UI-1"));
  assert.deepEqual(stackFindings(src, work, rules), []); // nothing changed

  writeFileSync(`${work}/src/old.tsx`, 'import { Button } from "@mui/material";\nimport { Box } from "@mui/system";\nexport const a = Button;\n'); // a NEW import
  writeFileSync(`${work}/src/login.ts`, 'import passport from "passport";\nimport { x } from "./local.ts";\nimport fs from "node:fs";\nexport const p = passport;\n');
  writeFileSync(`${work}/package.json`, JSON.stringify({ dependencies: { react: "1", "@mui/material": "5", antd: "5", jsonwebtoken: "9" } }));
  const f = stackFindings(src, work, rules);
  const msgs = f.map((x) => x.message).join("\n");
  assert.match(msgs, /UI-1: imports "@mui\/system"/);
  assert.match(msgs, /AUTH-1: imports "passport"/);
  assert.match(msgs, /UI-1: adds the dependency "antd"/);
  assert.match(msgs, /AUTH-1: adds the dependency "jsonwebtoken"/);
  assert.doesNotMatch(msgs, /"@mui\/material"/); // was there before the change
  assert.doesNotMatch(msgs, /local|node:fs/);
  assert.ok(f.every((x) => x.severity === "major" && x.category === "standards"));
  assert.match(f[0].fix ?? "", /Use (Potato|Sunset UI)/);
});

test("stack standards: sealed Sunset props, exposed client secret, Potato request without PKCE or state", async () => {
  const { contentFindings } = await import("./stack.ts");
  const ok = `import { Button, Stack } from "@MockCompany-ai/sunset-ui";\nexport const A = () => <Stack gap={2}><div className="mt-4"><Button onClick={() => go()}>Save</Button></div></Stack>;\n`;
  assert.deepEqual(contentFindings("a.tsx", "", ok), []); // className on OUR wrapper element is fine; a handler with => is fine

  const bad = `import { Button as B, Card } from "@MockCompany-ai/sunset-ui";\nexport const A = () => <Card style={{ margin: 4 }}><B className="x" onClick={() => go()}>Save</B></Card>;\n`;
  const f = contentFindings("a.tsx", ok, bad);
  assert.equal(f.length, 1);
  assert.match(f[0].message, /UI-2/);
  assert.deepEqual(contentFindings("a.tsx", bad, bad), []); // already there before the change: not blamed

  // the three components Sunset leaves open on purpose are never flagged
  const open = `import { HoverCardTrigger, ContextMenuTrigger, InputGroupButton } from "@MockCompany-ai/sunset-ui";\nexport const A = () => <><HoverCardTrigger asChild className="x"><a href="/u">Ann</a></HoverCardTrigger><ContextMenuTrigger style={{ a: 1 }}>x</ContextMenuTrigger><InputGroupButton className="y">go</InputGroupButton></>;\n`;
  assert.deepEqual(contentFindings("c.tsx", "", open), []);

  const multi =`import { Button } from "@MockCompany-ai/sunset-ui/button";\nexport const A = () => (\n  <Button\n    variant="outline"\n    asChild\n  >x</Button>\n);\n`;
  assert.match(contentFindings("b.tsx", "", multi)[0].message, /UI-2/);

  const secret = contentFindings("env.ts", "", "const s = process.env.NEXT_PUBLIC_POTATO_CLIENT_SECRET;\n");
  assert.equal(secret[0].severity, "blocker");
  assert.match(secret[0].message, /AUTH-3/);
  assert.deepEqual(contentFindings("env.ts", "", "const s = process.env.POTATO_CLIENT_SECRET;\n"), []); // server-only variable

  const noPkce = 'const u = "https://potato.MockCompany.org/auth?" + new URLSearchParams({ response_type: "code", client_id });';
  const m = contentFindings("login.ts", "", noPkce).map((x) => x.message).join("\n");
  assert.match(m, /AUTH-1: .*PKCE/);
  assert.match(m, /AUTH-2: .*state/);
  const good = 'const u = "https://potato.MockCompany.org/auth?" + new URLSearchParams({ response_type: "code", client_id, code_challenge, code_challenge_method: "S256", state });';
  assert.deepEqual(contentFindings("login.ts", "", good), []);
});

test("stack content checks follow stack.json: a real package and host are picked up, and without them nothing is checked", async () => {
  const { contentFindings } = await import("./stack.ts");
  const rules = [
    { id: "UI-1", area: "ui", use: "Acme UI", package: "@acme/ui-kit", forbid: [], reason: "r" },
    { id: "AUTH-1", area: "login", use: "Acme SSO", package: null, host: "sso.acme.example", forbid: [], reason: "r" },
  ];
  const sealed = `import { Card } from "@acme/ui-kit";\nexport const A = () => <Card style={{ margin: 4 }} />;`;
  assert.ok(contentFindings("a.tsx", "", sealed, rules).some((f) => f.message.startsWith("UI-2")));
  const noPkce = 'const u = "https://sso.acme.example/auth?" + new URLSearchParams({ response_type: "code" });';
  assert.ok(contentFindings("a.ts", "", noPkce, rules).some((f) => f.message.startsWith("AUTH-1")));
  assert.equal(contentFindings("a.tsx", "", sealed, []).length, 0); // no rules configured: no company-specific checks
  assert.equal(contentFindings("a.ts", "", 'const u = "https://sso.other.example/auth?response_type=code";', rules).length, 0); // another host is not Acme's
});
