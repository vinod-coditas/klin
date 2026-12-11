import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

// Deterministic repo profile: what the codebase is, how it is laid out, how it is tested, how it names things, which design
// patterns it visibly uses. Internal agent context only. Every claim carries counts so it can be checked, not trusted.
const SKIP = new Set(["node_modules", ".git", ".factory", ".opencode", ".claude", "dist", "build", "coverage", "__pycache__", ".venv", "target"]);
const CODE = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".java", ".kt", ".go", ".rs", ".rb", ".cs", ".php"]);
const LANG: Record<string, string> = { ".ts": "TypeScript", ".tsx": "TypeScript", ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".py": "Python", ".java": "Java", ".kt": "Kotlin", ".go": "Go", ".rs": "Rust", ".rb": "Ruby", ".cs": "C#", ".php": "PHP" };

// `text` has comments and string literals blanked out, so words inside strings or comments never count as code evidence.
export interface FileInfo { path: string; ext: string; lines: number; text: string; raw: string }

const stripNoise = (s: string) => s
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/g, '""')
  .replace(/(^|[^:"'])\/\/.*$/gm, "$1")
  .replace(/^\s*#.*$/gm, ""); // python/shell style comments

export function walk(root: string, dir = root, out: FileInfo[] = []): FileInfo[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith(".")) continue; // hidden folders are tooling or scratch, not the product
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(root, p, out);
    else if (e.isFile() && CODE.has(extname(e.name)) && statSync(p).size < 400_000) {
      const raw = readFileSync(p, "utf8");
      out.push({ path: relative(root, p).replace(/\\/g, "/"), ext: extname(e.name), lines: raw.split("\n").length, text: stripNoise(raw), raw });
    }
  }
  return out;
}

const style = (base: string) => /^[a-z0-9]+(-[a-z0-9]+)+$/.test(base) ? "kebab-case" : /^[a-z0-9]+(_[a-z0-9]+)+$/.test(base) ? "snake_case"
  : /^[A-Z][A-Za-z0-9]*$/.test(base) ? "PascalCase" : /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(base) ? "camelCase" : "single-word";

const PATTERNS: [string, RegExp, string][] = [
  ["Service layer", /\bclass\s+\w+Service\b|\b\w+Service\s*=|\/services?\//i, "classes/files named *Service"],
  ["Repository", /\bclass\s+\w+Repositor(y|ies)\b|\/repositor(y|ies)\//i, "*Repository classes or a repositories/ folder"],
  ["Controller / handler", /\bclass\s+\w+(Controller|Handler)\b|\/(controllers?|handlers?|routes?)\//i, "*Controller/*Handler or routes/ folder"],
  ["Factory", /\bfunction\s+create[A-Z]\w+|\bclass\s+\w+Factory\b|\b\w+Factory\b/, "create*() functions or *Factory"],
  ["Builder", /\bclass\s+\w+Builder\b|\.build\(\)/, "*Builder or fluent .build()"],
  ["Singleton", /\bgetInstance\s*\(|private\s+static\s+instance/, "getInstance() / static instance"],
  ["Adapter", /\bclass\s+\w+Adapter\b|\/adapters?\//i, "*Adapter or adapters/ folder"],
  ["Middleware", /\bmiddleware\b|\(req,\s*res,\s*next\)/i, "middleware functions"],
  ["Dependency injection", /@Injectable\b|@Inject\b|constructor\s*\([^)]*(private|readonly)\s+\w+:\s*\w+/, "constructor-injected dependencies / @Injectable"],
  ["Pure functions + data (functional style)", /^export\s+(function|const)\s+\w+/m, "exported functions, no classes needed"],
];

function readJson(p: string): any { try { return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, "")); } catch { return undefined; } }

export function profile(root: string): string {
  const files = walk(root);
  if (!files.length) return "Repository profile: no source files found.\n";
  const out: string[] = ["# Repository profile (generated from the code; counts are evidence)", ""];

  const byLang = new Map<string, { files: number; lines: number }>();
  for (const f of files) { const l = LANG[f.ext]; const c = byLang.get(l) ?? { files: 0, lines: 0 }; c.files++; c.lines += f.lines; byLang.set(l, c); }
  const langs = [...byLang].sort((a, b) => b[1].lines - a[1].lines);
  out.push(`**Languages:** ${langs.map(([l, c]) => `${l} (${c.files} files, ${c.lines} lines)`).join(", ")}`);

  const pkg = readJson(join(root, "package.json"));
  const manifests = ["package.json", "tsconfig.json", "pyproject.toml", "requirements.txt", "pom.xml", "build.gradle", "go.mod", "Cargo.toml", "Gemfile"].filter((m) => existsSync(join(root, m)));
  if (manifests.length) out.push(`**Build manifests:** ${manifests.join(", ")}`);
  if (pkg) {
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    out.push(`**Package:** ${pkg.name ?? "(unnamed)"}${pkg.type ? `, module type ${pkg.type}` : ""}; ${deps.length ? `dependencies: ${deps.slice(0, 12).join(", ")}${deps.length > 12 ? ", ..." : ""}` : "no third-party dependencies"}`);
    if (pkg.scripts && Object.keys(pkg.scripts).length) out.push(`**Scripts:** ${Object.entries(pkg.scripts).map(([k, v]) => `\`${k}\` = \`${v}\``).join("; ")}`);
  }

  const tops = new Map<string, number>();
  for (const f of files) { const t = f.path.includes("/") ? f.path.split("/")[0] + "/" : "(root)"; tops.set(t, (tops.get(t) ?? 0) + 1); }
  out.push(`**Layout (source files per top-level folder):** ${[...tops].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(", ")}`);

  const isTest = (f: FileInfo) => /(^|\/)(tests?|__tests__|spec)\//.test(f.path) || /\.(test|spec)\.\w+$/.test(f.path) || /(^|\/)test_\w+\.py$/.test(f.path);
  const tests = files.filter(isTest), src = files.filter((f) => !isTest(f));
  const fw = ["jest", "vitest", "mocha", "ava", "pytest", "junit"].find((k) => JSON.stringify(pkg ?? {}).includes(`"${k}`) || files.some((f) => f.raw.includes(`import ${k}`) || f.raw.includes(`from ${k}`)))
    ?? (tests.some((f) => /from "node:test"|require\("node:test"\)/.test(f.raw)) ? "node:test (built in)" : tests.length ? "unrecognised" : "none found");
  out.push(`**Tests:** ${tests.length} test files vs ${src.length} source files; framework: ${fw}; location: ${[...new Set(tests.map((f) => f.path.includes("/") ? f.path.split("/")[0] + "/" : "(next to source)"))].join(", ") || "n/a"}`);

  const styles = new Map<string, number>();
  for (const f of src) { const base = f.path.split("/").pop()!.replace(/\.[^.]+$/, ""); const s = style(base); if (s !== "single-word") styles.set(s, (styles.get(s) ?? 0) + 1); }
  const importExt = src.filter((f) => /from\s+["']\.\.?\/[^"']+\.(ts|js)["']/.test(f.raw)).length;
  const sty = [...styles].sort((a, b) => b[1] - a[1]);
  out.push(`**Conventions:** file names ${sty.length ? sty.map(([s, n]) => `${s} (${n})`).join(", ") : "mostly single words"}; ${importExt ? `relative imports include the file extension (${importExt} files)` : "relative imports omit file extensions"}; ${src.filter((f) => /\bexport\s+default\b/.test(f.text)).length} files use default exports, ${src.filter((f) => /\bexport\s+(function|const|class|interface|type)\b/.test(f.text)).length} use named exports`);

  const found = PATTERNS.flatMap(([name, re, what]) => { const hit = src.filter((f) => re.test(f.path) || re.test(f.text)); return hit.length ? [{ name, n: hit.length, what, eg: hit[0].path }] : []; });
  out.push("", "**Design patterns visible in the code (heuristic; evidence = files matched):**");
  out.push(...(found.length ? found.map((p) => `- ${p.name}: ${p.n} file(s), ${p.what}, e.g. \`${p.eg}\``) : ["- none detected"]));
  out.push("", "Match this style and these patterns in new code. Do not introduce a new pattern unless the task requires it.", "");
  return out.join("\n");
}
