// Verifies backticked repo/cross-repo paths (case-exact via git), card links and size budgets.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const root = resolve(import.meta.dir, "..");
const CAP: Record<string, [number, number]> = { "CLAUDE.md": [120, 16000], "../CLAUDE.md": [30, 4000] };
const RE: Record<string, RegExp> = {
  app: /^(?:(?:src|test|scripts|docs|resources|model-registry)\/|CLAUDE\.md$|LICENSE-T3CODE\.txt$|cleanup\.js$|electron-builder\.json$|main\.js$|package(?:-lock)?\.json$|preload\.js$|\.nvmrc$)/,
  backend: /^(?:(?:packages|docs|scripts|specs|config)\/|CLAUDE\.md$|package\.json$|tsconfig\.base\.json$|bun\.lock$|README\.md$)/,
};
const load = (cwd: string): Set<string> | null => {
  if (!existsSync(join(cwd, ".git"))) return null;
  const set = new Set<string>();
  const git = ["ls-files", "-co", "--exclude-standard"];
  for (const f of execFileSync("git", git, { cwd, encoding: "utf8" }).split(/\r?\n/)) {
    for (let d = f; d && d !== "."; d = dirname(d)) set.add(d).add(`${d}/`);
  }
  return set;
};
const at = (p: string) => resolve(root, p);
const idx: Record<string, Set<string> | null> = { backend: load(root), app: load(at("../app")) ?? load(at("../openwhispr-pa")) };
if (!idx.backend) { console.error("FAIL: missing .git index for backend"); process.exit(1); }
const cards = [...idx.backend].filter((f) => /^docs\/(context|reference)\/[^/]+\.md$/.test(f)).sort();
const docs: [string, string, string | null][] = ["CLAUDE.md", ...cards].map((f) => [f, at(f), "backend"]);
const parent = [at("../CLAUDE.md"), at("../PA/CLAUDE.md")].find((p) => existsSync(p));
if (parent) docs.push(["../CLAUDE.md", parent, null]);
const claude = readFileSync(at("CLAUDE.md"), "utf8");
const errs = cards.filter((c) => !claude.includes(c)).map((c) => `CLAUDE.md missing link: ${c}`);
let checked = 0;
for (const [label, abs, own] of docs) {
  const text = readFileSync(abs, "utf8");
  const lines = text.trimEnd().split(/\r?\n/);
  const [maxL, maxB] = CAP[label] ?? (label.startsWith("docs/context/") ? [80, 10240] : [Infinity, Infinity]);
  if (lines.length > maxL || Buffer.byteLength(text) > maxB) errs.push(`${label} over budget`);
  let fence: string | null = null;
  for (const [i, line] of lines.entries()) {
    const fm = line.match(/^\s*(`{3,}|~{3,})([^`~]*)$/);
    if (fm && !fence) fence = fm[1] ?? null;
    else if (fm && !(fm[2] ?? "").trim() && fm[1]!.startsWith(fence!)) fence = null;
    if (fence || fm) continue;
    for (const m of line.matchAll(/``([^`\n]+)``|`([^`\n]+)`/g))
      for (const raw of (m[1] ?? m[2] ?? "").trim().split(/\s+/)) {
        const tok = raw.replace(/^['"]|['",;]+$/g, "");
        if (!tok || /[<>|{}()[\]$]/.test(tok) || /^(https?:|\/|~\/|\.\.?\/)/.test(tok)) continue;
        const base = tok.replace(/(:\d+(?::\d+)?(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
        const repo = /^(app|backend)\//.test(base) ? base.split("/", 1)[0] : own;
        const rel = repo && base.startsWith(`${repo}/`) ? base.slice(repo.length + 1) : base;
        const set = repo ? idx[repo] : null;
        if (!repo || !set || !RE[repo]?.test(rel)) continue;
        checked++;
        const ok = rel.includes("*") ? [...set].some((p) => new Bun.Glob(rel).match(p)) : set.has(rel);
        if (base !== tok) errs.push(`${label}:${i + 1} line number not allowed: ${tok}`);
        else if (!ok) errs.push(`${label}:${i + 1} missing path: ${base}`);
      }
  }
  if (fence) errs.push(`${label} unclosed code fence`);
}
if (errs.length) { console.error(`FAIL (${errs.length}):\n${errs.join("\n")}`); process.exit(1); }
console.log(`OK: verified ${checked} paths across ${docs.length} files`);
