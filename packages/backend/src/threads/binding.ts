import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ProjectRoute } from "@pa/shared";
import { canonicalizePath, expandHome } from "@pa/shared/paths";
import { type Settings } from "../core/settings";

export type Binding =
  | { root: string; status: "verified"; projectId: string }
  | { root: string; status: "unverified"; reason: string }
  | { root: string; status: "missing" };

const REQUIRED_COLUMNS = ["project_id", "workspace_root", "deleted_at", "archived_at"];

export function defaultStateDb(settings: Settings, homeDir?: string): string {
  const threads = settings.config.threads;
  if (threads?.t3_state_db) return expandHome(threads.t3_state_db, homeDir);
  return join(expandHome(threads?.t3_base_dir ?? "~/.t3", homeDir), "userdata", "statev2.sqlite");
}

function canonical(path: string, homeDir?: string): string {
  try {
    return canonicalizePath(path, homeDir);
  } catch {
    return expandHome(path, homeDir);
  }
}

// Canonical PA roots that get a T3 project binding: every registry project (routes.yaml without one) plus roots.privat, deduplicated.
export function threadRoots(settings: Settings, homeDir?: string, projects: readonly { route: ProjectRoute; root: string | null }[] =
  settings.routes.routes.map((route) => ({ route, root: null }))): { root: string; routeId: string | null; name: string }[] {
  const roots = new Map<string, { root: string; routeId: string | null; name: string }>();
  const privat = canonical(settings.config.roots.privat, homeDir);
  roots.set(privat, { root: privat, routeId: null, name: "Privat" });
  for (const { route, root: known } of projects) {
    const root = known ?? canonical(route.root_path, homeDir);
    if (!roots.has(root)) roots.set(root, { root, routeId: route.id, name: route.name ?? route.id });
  }
  return [...roots.values()];
}

export type ProjectRow = { project_id: string; workspace_root: string; title: string | null };

// Reads live T3 projects read-only; any schema drift or read error disables every binding.
export function readT3Projects(dbPath: string): { ok: true; rows: ProjectRow[] } | { ok: false; reason: string } {
  if (!existsSync(dbPath)) return { ok: false, reason: "T3 state database not found" };
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, strict: true });
    db.exec("PRAGMA busy_timeout = 500");
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(projection_projects)").all().map(({ name }) => name));
    if (!REQUIRED_COLUMNS.every((column) => columns.has(column))) return { ok: false, reason: "Unsupported T3 state database schema" };
    const rows = db.query<ProjectRow, []>(`SELECT project_id, workspace_root, ${columns.has("title") ? "title" : "NULL AS title"} FROM projection_projects
      WHERE deleted_at IS NULL AND archived_at IS NULL`).all();
    return { ok: true, rows: rows.filter((row) => typeof row.project_id === "string" && typeof row.workspace_root === "string") };
  } catch {
    return { ok: false, reason: "T3 state database is unreadable" };
  } finally {
    db?.close();
  }
}

export const rootKey = (root: string) => root.normalize("NFC").toLowerCase();

// The one rule for which T3 projects use a folder: canonical workspace roots compared case-insensitively.
export function t3ProjectsByRoot(rows: readonly ProjectRow[], homeDir?: string): Map<string, string[]> {
  const byRoot = new Map<string, string[]>();
  for (const row of rows) {
    const key = rootKey(canonical(row.workspace_root, homeDir));
    const ids = byRoot.get(key) ?? [];
    if (!ids.includes(row.project_id)) ids.push(row.project_id);
    byRoot.set(key, ids);
  }
  return byRoot;
}

// Binds each root to the project whose workspace root equals it; enclosing projects never count, several mean none.
export function bindRoots(roots: readonly string[], dbPath: string, homeDir?: string): Map<string, Binding> {
  const projects = readT3Projects(dbPath);
  const byRoot = projects.ok ? t3ProjectsByRoot(projects.rows, homeDir) : new Map<string, string[]>();
  const bindings = new Map<string, Binding>();
  for (const root of roots) {
    if (!projects.ok) {
      bindings.set(root, { root, status: "unverified", reason: projects.reason });
      continue;
    }
    const ids = byRoot.get(rootKey(root)) ?? [];
    if (ids.length === 1 && ids[0]) bindings.set(root, { root, status: "verified", projectId: ids[0] });
    else if (ids.length > 1) bindings.set(root, { root, status: "unverified", reason: "Several T3 projects use this folder" });
    else bindings.set(root, { root, status: "missing" });
  }
  return bindings;
}
