import { execFileSync } from "node:child_process";

type Check = { name: string; ok: boolean; detail: string };

// shell:true so Windows .cmd/.ps1 shims (npm global bins) resolve
function run(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", shell: true, timeout: 20000 }).trim();
}

function check(name: string, fn: () => string): Check {
  try {
    return { name, ok: true, detail: fn().split("\n")[0] };
  } catch (e) {
    return { name, ok: false, detail: String((e as Error).message).split("\n")[0] };
  }
}

function doctor(): number {
  const checks = [
    check("node", () => run("node", ["--version"])),
    check("docker", () => run("docker", ["--version"])),
    check("docker daemon", () => run("docker", ["info", "--format", "{{.ServerVersion}}"])),
    check("opencode", () => run("opencode", ["--version"])),
    check("git", () => run("git", ["--version"])),
  ];
  for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
  return checks.every((c) => c.ok) ? 0 : 1;
}

const [cmd] = process.argv.slice(2);
if (cmd === "doctor") process.exit(doctor());
console.error("usage: factory <doctor>");
process.exit(2);
