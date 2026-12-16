#!/usr/bin/env bun
// Verifies backticked repo/cross-repo paths (case-exact via git), card links and size budgets.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
type Repo = { re: RegExp; files?: Set<string>; dirs?: Set<string> };
const APP = /^(?:(?:src|test|scripts|docs|resources|model-registry|\.github)\/|CLAUDE\.md$|LICENSE-T3CODE\.txt$|cleanup\.js$|electron-builder(?:\.variant)?\.(?:json|cjs)$|main\.js$|package(?:-lock)?\.json$|preload\.js$|\.nvmrc$)/;
const BACKEND = /^(?:(?:packages|docs|scripts|specs|config)\/|CLAUDE\.md$|package\.json$|tsconfig\.base\.json$|bun\.lock$|bunfig\.toml$|README\.md$)/;
const CAP: Record<string, [number, number]> = { "CLAUDE.md": [120, 16384], "../CLAUDE.md": [30, 4096] };
const cap = (f: string) => CAP[f] ?? (f.startsWith("docs/context/") ? [80, 10240] : [Infinity, 24576]);
const up = (d: string): string[] => (d === "." ? [] : [d, `${d}/`, ...up(dirname(d))]);
const has = ({ files, dirs }: Required<Repo>, p: string) =>
  p.includes("*") ? [...files].some((x) => new Bun.Glob(p).match(x)) : files.has(p) || dirs.has(p);
const load = (cwd: string, re: RegExp): Repo => {
  if (!existsSync(join(cwd, ".git"))) return { re };
  const out = execFileSync("git", ["ls-files", "-zco", "--exclude-standard"], { cwd, encoding: "utf8" });
  const files = new Set(out.split("\0").filter((f) => f && existsSync(join(cwd, f))));
  return { re, files, dirs: new Set([...files].flatMap((f) => up(dirname(f)))) };
};
const at = (p: string) => resolve(import.meta.dir, "..", p);
const app = existsSync(at("../app/.git")) ? at("../app") : at("../openwhispr-pa");
const idx: Record<string, Repo> = { backend: load(at("."), BACKEND), app: load(app, APP) };
if (!idx.backend!.files) { console.error("FAIL: missing .git index for backend"); process.exit(1); }
if (!idx.app!.files) console.warn("WARN: app checkout not found; app/ paths unchecked");
const cards = [...idx.backend!.files].filter((f) => /^docs\/(context|reference)\/[^/]+\.md$/.test(f)).sort();
const docs: [string, string, string | null][] = ["CLAUDE.md", ...cards].map((f) => [f, at(f), "backend"]);
const parent = [at("../CLAUDE.md"), at("../PA/CLAUDE.md")].find((p) => existsSync(p));
if (parent) docs.push(["../CLAUDE.md", parent, null]);
const errs: string[] = [];
const linked = new Set<string>();
let checked = 0;
for (const [label, abs, own] of docs) {
  const text = readFileSync(abs, "utf8");
  const hide = (c: string) => c.replace(/[^\n]/g, "");
  const lines = text.replace(/<!--[\s\S]*?-->/g, hide).replace(/\r?\n$/, "").split(/\r?\n/);
  const [maxL, maxB] = cap(label);
  if (lines.length > maxL || Buffer.byteLength(text) > maxB) errs.push(`${label} over budget`);
  let fence: string | null = null;
  for (const [i, line] of lines.entries()) {
    const fm = line.match(/^ {0,3}(`{3,}(?!.*`)|~{3,})(.*)$/);
    if (fm) fence = !fence ? fm[1]! : !fm[2]!.trim() && fm[1]!.startsWith(fence) ? null : fence;
    if (fence || fm) continue;
    for (const m of line.matchAll(/``([^`\n]+)``|`([^`\n]+)`/g))
      for (const raw of (m[1] ?? m[2] ?? "").trim().split(/\s+/)) {
        const tok = raw.replace(/^['"]|['",;:]+$/g, "");
        if (!tok || /[<>|{}()[\]$]/.test(tok) || /^(https?:|\/|~\/|\.\.?\/)/.test(tok)) continue;
        const base = tok.replace(/(:\d+(?::\d+)?(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
        if (label === "CLAUDE.md") linked.add(base);
        const [, pre, rel = ""] = base.match(/^(?:(app|backend)\/)?(.*)$/) ?? [];
        const repo = pre ?? own, r = repo ? idx[repo] : undefined;
        if (!r?.files || !rel || !(pre || r.re.test(rel))) continue;
        checked++;
        if (base !== tok || !has(r as Required<Repo>, rel)) errs.push(`${label}:${i + 1} bad path or :line: ${tok}`);
      }
  }
  if (fence) errs.push(`${label} unclosed code fence`);
}
errs.push(...cards.filter((c) => !linked.has(c)).map((c) => `unlinked: ${c}`));
if (errs.length) { console.error(`FAIL (${errs.length}):\n${errs.join("\n")}`); process.exit(1); }
console.log(`OK: verified ${checked} paths across ${docs.length} files`);
