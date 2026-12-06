import { type Database } from "bun:sqlite";
import { type Dirent, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type ProjectRoute } from "@pa/shared";
import { expandHome, getConfiguredRoots } from "@pa/shared/paths";
import { z } from "zod";
import { defaultStateDb, t3ProjectsByRoot } from "../threads/binding";
import { assignIds, canonical, type CatalogProject, catalogOf, discoverT3Projects, rootKey, routeFor } from "./catalog";
import { type Settings } from "./settings";
import { getKv, setKv } from "./state";

export type FileMapKind = "todos" | "todo_target" | "wishes" | "inbox" | "timeline" | "meetings" | "raw_transcripts";
export type FileMapEntry = { kind: FileMapKind; path: string };
export type ProjectOrigin = "route" | "t3" | "manual";
export type RegistryEntry = {
  id: string;
  root: string;
  name: string;
  origin: ProjectOrigin;
  wishes: boolean;
  t3ProjectId: string | null;
  parentOverride: string | null;
  parent: string | null;
  fileMap: FileMapEntry[];
};

// What the decision point sees of each project; `bound` = one live T3 project uses the folder.
export type Member = { id: string; root: string; name: string; origin: ProjectOrigin; bound: boolean; wishes: boolean; parentOverride: string | null };
export type Alias = { id: string; root: string; project: string };
export type RegistryState = { members: readonly Member[]; aliases: readonly Alias[]; allowed: readonly string[] };
export type Change =
  | { kind: "register"; root: string; origin: ProjectOrigin; id?: string; name?: string; wishes?: boolean }
  | { kind: "route"; id: string; root: string; known: boolean; name?: string }
  | { kind: "unroute"; id: string }
  | { kind: "unwish"; id: string }
  | { kind: "parent"; id: string; parent: string | null };
export type Op =
  | { op: "insert"; id: string; root: string; name: string; origin: ProjectOrigin }
  | { op: "move"; id: string; from: string; root: string }
  | { op: "origin"; id: string; origin: ProjectOrigin }
  | { op: "wishes"; id: string; on: boolean }
  | { op: "alias"; id: string; root: string; project: string }
  | { op: "parent"; id: string; parent: string | null }
  | { op: "delete"; id: string };
export type Refusal = { ok: false; code: "outside" | "owned" | "id_taken" | "exists" | "cycle" | "unknown"; reason: string };
export type Decision = { ok: true; id: string; ops: Op[] } | Refusal;

type Row = {
  id: string; root: string; name: string; origin: ProjectOrigin; wishes: number; t3_project_id: string | null;
  parent_override: string | null; file_map_json: string | null;
};
type RouteRoot = { id: string; root: string | null; name?: string };

const LEGACY_MANUAL_KEY = "automations.chat_wishes.projects";
const SEEDED_KEY = "project_registry.seeded";
const CACHE_MS = 60_000;
const SCAN_DEPTH = 3;
const SCAN_BUDGET = 2000;

const FileMapSchema = z.array(z.object({
  kind: z.enum(["todos", "todo_target", "wishes", "inbox", "timeline", "meetings", "raw_transcripts"]), path: z.string(),
}));
const ManualSchema = z.array(z.object({ name: z.string().min(1), root: z.string().min(1) }));
const FiledSchema = z.object({ root: z.string(), route: z.object({ id: z.string() }) });

const prefix = (root: string) => rootKey(root.endsWith("/") ? root : `${root}/`);
const below = (path: string, root: string) => rootKey(path).startsWith(prefix(root)) && rootKey(path) !== rootKey(root);
const sameRoot = (a: string, b: string) => rootKey(a) === rootKey(b);
const plain = (path: string, kind: "file" | "dir") => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return kind === "file" ? stat?.isFile() === true : stat?.isDirectory() === true;
};

export const admitted = (root: string, allowed: readonly string[]) => allowed.some((parent) => sameRoot(root, parent) || below(root, parent));

function parseJson<T>(schema: z.ZodType<T>, json: string | null): T | undefined {
  try {
    return schema.safeParse(JSON.parse(json ?? "null")).data;
  } catch {
    return undefined;
  }
}

// The effective parent: a valid override, else the nearest registered ancestor.
export function parentOf(members: readonly Member[], id: string): string | null {
  const member = members.find((item) => item.id === id);
  if (!member) return null;
  const override = member.parentOverride;
  if (override && override !== id && members.some((item) => item.id === override)) return override;
  return members.filter((other) => below(member.root, other.root)).sort((a, b) => b.root.length - a.root.length)[0]?.id ?? null;
}

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ ok: false, code, reason });

// The one decision point for membership, identity and nesting; every registry write asks it first.
export function decide(state: RegistryState, change: Change): Decision {
  const byId = (id: string) => state.members.find((member) => member.id === id);
  if (change.kind === "parent") {
    if (!byId(change.id)) return refuse("unknown", `Unknown project "${change.id}"`);
    if (change.parent !== null && (change.parent === change.id || !byId(change.parent))) return refuse("unknown", `Unknown parent "${change.parent}"`);
    const trial = state.members.map((member) => member.id === change.id ? { ...member, parentOverride: change.parent } : member);
    const seen = new Set<string>();
    for (let cursor = parentOf(trial, change.id); cursor && !seen.has(cursor); cursor = parentOf(trial, cursor)) {
      if (cursor === change.id) return refuse("cycle", `"${change.parent}" is nested inside "${change.id}"`);
      seen.add(cursor);
    }
    return { ok: true, id: change.id, ops: [{ op: "parent", id: change.id, parent: change.parent }] };
  }
  if (change.kind === "unroute" || change.kind === "unwish") {
    const member = byId(change.id);
    const done = (...ops: Op[]): Decision => ({ ok: true, id: change.id, ops });
    if (!member) return done();
    if (change.kind === "unroute") {
      if (member.origin !== "route") return done();
      if (member.bound) return done({ op: "origin", id: member.id, origin: "t3" });
      return done(member.wishes ? { op: "origin", id: member.id, origin: "manual" } : { op: "delete", id: member.id });
    }
    if (member.wishes) return done(member.origin === "manual" && !member.bound ? { op: "delete", id: member.id } : { op: "wishes", id: member.id, on: false });
    if (member.origin === "t3" && !member.bound) return done({ op: "delete", id: member.id });
    return refuse("unknown", `${member.root} was not added by hand`);
  }
  const { root } = change;
  const origin = change.kind === "route" ? "route" : change.origin;
  if (!admitted(root, state.allowed)) return refuse("outside", `${root} is outside the configured roots`);
  const owner = state.members.find((member) => sameRoot(member.root, root));
  if (owner && (change.id === undefined || owner.id === change.id)) {
    const ops: Op[] = [];
    if (origin === "route" && owner.origin !== "route") ops.push({ op: "origin", id: owner.id, origin: "route" });
    if (change.kind === "register" && change.wishes) {
      if (owner.wishes) return refuse("exists", `${root} is already listed`);
      ops.push({ op: "wishes", id: owner.id, on: true });
    }
    return { ok: true, id: owner.id, ops };
  }
  if (owner) return refuse("owned", `${root} already belongs to project "${owner.id}"`);
  const wishes = (id: string): Op[] => change.kind === "register" && change.wishes ? [{ op: "wishes", id, on: true }] : [];
  if (change.id === undefined) {
    const taken = [...state.members.map(({ id }) => id), ...state.aliases.map(({ id }) => id)];
    const [assigned] = assignIds(taken, state.members.map(({ name }) => name), [root]);
    if (!assigned) return refuse("unknown", `No valid project id for ${root}`);
    return { ok: true, id: assigned.id, ops: [{ op: "insert", id: assigned.id, root, name: change.name ?? assigned.name, origin }, ...wishes(assigned.id)] };
  }
  const { id } = change;
  const holder = byId(id);
  if (holder && change.kind === "route" && change.known && holder.origin === "route") {
    return { ok: true, id, ops: [{ op: "move", id, from: holder.root, root }] };
  }
  if (holder) return refuse("id_taken", `Project id "${id}" already belongs to ${holder.root}`);
  const former = state.aliases.find((alias) => alias.id === id && alias.project !== id);
  if (former) return refuse("id_taken", `Project id "${id}" is a former id of project "${former.project}"`);
  return { ok: true, id, ops: [{ op: "insert", id, root, name: change.name ?? id, origin }, ...wishes(id)] };
}

// The state after an op, so a set of changes is decided against itself as well as the registry.
export function step(state: RegistryState, op: Op): RegistryState {
  const members = (map: (member: Member) => Member) => ({ ...state, members: state.members.map(map) });
  switch (op.op) {
    case "insert":
      return { ...state, members: [...state.members, { id: op.id, root: op.root, name: op.name, origin: op.origin, bound: false, wishes: false, parentOverride: null }] };
    case "move":
      return { ...members((m) => m.id === op.id ? { ...m, root: op.root } : m), aliases: [...state.aliases, { id: op.id, root: op.from, project: op.id }] };
    case "origin":
      return members((m) => m.id === op.id ? { ...m, origin: op.origin } : m);
    case "wishes":
      return members((m) => m.id === op.id ? { ...m, wishes: op.on } : m);
    case "alias":
      return { ...state, aliases: [...state.aliases, { id: op.id, root: op.root, project: op.project }] };
    case "parent":
      return members((m) => m.id === op.id ? { ...m, parentOverride: op.parent } : m);
    case "delete":
      return {
        ...state,
        members: state.members.filter((m) => m.id !== op.id).map((m) => m.parentOverride === op.id ? { ...m, parentOverride: null } : m),
        aliases: state.aliases.filter((alias) => alias.project !== op.id),
      };
  }
}

// A settings save as ops: removed routes leave first, then every route is decided; only a changed route can conflict.
export function planRoutes(state: RegistryState, previous: readonly RouteRoot[], next: readonly RouteRoot[]): { ops: Op[]; conflict: string | null } {
  const before = new Map(previous.map(({ id, root }) => [id, root && rootKey(root)]));
  const kept = new Set(next.map(({ id }) => id));
  const ops: Op[] = [];
  let current = state;
  const run = (change: Change): Refusal | null => {
    const decision = decide(current, change);
    if (!decision.ok) return decision;
    for (const op of decision.ops) current = step(current, op);
    ops.push(...decision.ops);
    return null;
  };
  for (const { id } of previous) if (!kept.has(id)) run({ kind: "unroute", id });
  for (const { id, root, name } of next) {
    if (!root) continue;
    const refused = run({ kind: "route", id, root, name, known: before.has(id) });
    if (refused && before.get(id) !== rootKey(root)) return { ops, conflict: refused.reason };
  }
  return { ops, conflict: null };
}

export class RegistryConflictError extends Error {}

export function createProjectRegistry(options: { db: Database; settings: () => Settings; homeDir?: string; now?: () => number }) {
  const { db, homeDir, now = Date.now } = options;
  let version = 0;
  let cached: { settings: Settings; until: number; version: number; t3: string; entries: RegistryEntry[]; catalog?: CatalogProject[] } | undefined;

  const rows = () => db.query<Row, []>(`SELECT id, root, name, origin, wishes, t3_project_id, parent_override, file_map_json
    FROM project_registry ORDER BY root`).all();
  const aliases = () => db.query<Alias, []>("SELECT id, root, project_id AS project FROM project_alias ORDER BY id, root").all();
  const member = (row: Row): Member => ({
    id: row.id, root: row.root, name: row.name, origin: row.origin, bound: row.t3_project_id !== null, wishes: row.wishes === 1, parentOverride: row.parent_override,
  });
  const allowed = (settings: Settings) => getConfiguredRoots(settings.config).map((path) => canonical(path, homeDir) ?? expandHome(path, homeDir));
  const state = (settings = options.settings()): RegistryState => ({ members: rows().map(member), aliases: aliases(), allowed: allowed(settings) });
  const totalChanges = () => db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;

  // Runs writes in one transaction and invalidates the cache only when a row changed.
  function write<T>(work: () => T): T {
    const before = totalChanges();
    const result = db.transaction(work)();
    if (totalChanges() !== before) version++;
    return result;
  }

  function execute(op: Op): void {
    switch (op.op) {
      case "insert":
        db.run(`INSERT OR IGNORE INTO project_registry (id, root, root_key, name, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [op.id, op.root, rootKey(op.root), op.name, op.origin, now()]);
        return;
      case "move":
        db.run("UPDATE project_registry SET root = ?, root_key = ?, file_map_json = NULL, map_generated_at = NULL WHERE id = ?", [op.root, rootKey(op.root), op.id]);
        db.run("INSERT OR IGNORE INTO project_alias (id, root, root_key, project_id) VALUES (?, ?, ?, ?)", [op.id, op.from, rootKey(op.from), op.id]);
        return;
      case "origin":
        db.run("UPDATE project_registry SET origin = ? WHERE id = ? AND origin != ?", [op.origin, op.id, op.origin]);
        return;
      case "wishes":
        db.run("UPDATE project_registry SET wishes = ? WHERE id = ? AND wishes != ?", [Number(op.on), op.id, Number(op.on)]);
        return;
      case "alias":
        db.run("INSERT OR IGNORE INTO project_alias (id, root, root_key, project_id) VALUES (?, ?, ?, ?)", [op.id, op.root, rootKey(op.root), op.project]);
        return;
      case "parent":
        db.run("UPDATE project_registry SET parent_override = ? WHERE id = ? AND parent_override IS NOT ?", [op.parent, op.id, op.parent]);
        return;
      case "delete":
        db.run("UPDATE project_registry SET parent_override = NULL WHERE parent_override = ?", [op.id]);
        db.run("DELETE FROM project_alias WHERE project_id = ?", [op.id]);
        db.run("DELETE FROM project_registry WHERE id = ?", [op.id]);
        return;
    }
  }

  // Every project that got a new root is mapped once its membership is settled.
  function mapNewRoots(ops: readonly Op[], settings: Settings): void {
    const mapped = ops.flatMap((op) => op.op === "insert" || op.op === "move" ? [op.id] : []);
    if (mapped.length) buildMaps(mapped, settings);
  }

  function commit(ops: readonly Op[]): void {
    write(() => ops.forEach(execute));
    mapNewRoots(ops, options.settings());
  }

  // Meeting filings name (id, root) pairs, newest first.
  function filedProjects(): { id: string; root: string }[] {
    const notes = db.query<{ id: string; root: string }, []>(`SELECT routed_project_id AS id, routed_root AS root FROM note_sync_state
      WHERE routed_project_id IS NOT NULL AND routed_root IS NOT NULL ORDER BY updated_at DESC`).all();
    const stored = [
      ...db.query<{ json: string }, []>("SELECT ownership_json AS json FROM triage_items WHERE ownership_json IS NOT NULL ORDER BY created_at DESC").all(),
      ...db.query<{ json: string }, []>("SELECT value AS json FROM kv_state WHERE key LIKE 'openwhispr_auto_project:%'").all(),
    ].flatMap(({ json }) => {
      const filed = parseJson(FiledSchema, json);
      return filed ? [{ id: filed.route.id, root: filed.root }] : [];
    });
    return [...notes, ...stored];
  }

  // Once ever: routes, today's T3 slugs (renamed to the newest filed id per root), former filed ids as aliases, the legacy Wishes list.
  function seed(settings: Settings, t3: ReturnType<typeof discoverT3Projects>): Op[] {
    let current: RegistryState = state(settings);
    const ops: Op[] = [];
    const run = (change: Change) => {
      const decision = decide(current, change);
      if (!decision.ok) return null;
      for (const op of decision.ops) current = step(current, op);
      ops.push(...decision.ops);
      return decision.id;
    };
    for (const route of settings.routes.routes) {
      const root = canonical(route.root_path, homeDir);
      if (root) run({ kind: "route", id: route.id, root, name: route.name ?? route.id, known: false });
    }
    const filed = filedProjects().flatMap(({ id, root }) => {
      const path = canonical(root, homeDir);
      return path ? [{ id, root: path }] : [];
    });
    const taken = () => new Set([...current.members.map(({ id }) => id), ...current.aliases.map(({ id }) => id)]);
    const found = t3.ok && settings.config.router.discovery.t3
      ? assignIds(taken(), current.members.map(({ name }) => name), t3.roots.filter((root) => !current.members.some((m) => sameRoot(m.root, root)))) : [];
    const newest = new Map<string, string>();
    for (const { id, root } of filed) if (!newest.has(rootKey(root))) newest.set(rootKey(root), id);
    const ids = taken();
    for (const project of found) {
      const id = newest.get(rootKey(project.root));
      if (id && id !== project.id && !ids.has(id) && !found.some((other) => other.id === id)) project.id = id;
      ids.add(project.id);
    }
    for (const project of found) run({ kind: "register", origin: "t3", ...project });
    for (const { id, root } of filed) {
      const owner = current.members.find((m) => sameRoot(m.root, root));
      if (owner?.id === id) continue;
      const project = owner?.id ?? (plain(root, "dir") ? run({ kind: "register", origin: "t3", root, id, name: basename(root) })
        ?? run({ kind: "register", origin: "t3", root, name: basename(root) }) : null);
      if (project && project !== id && !current.aliases.some((alias) => alias.id === id && sameRoot(alias.root, root))) {
        const op: Op = { op: "alias", id, root, project };
        current = step(current, op);
        ops.push(op);
      }
    }
    for (const { name, root: raw } of parseJson(ManualSchema, getKv(db, LEGACY_MANUAL_KEY)) ?? []) {
      const root = canonical(raw, homeDir);
      if (root) run({ kind: "register", origin: "manual", root, name, wishes: true });
    }
    return ops;
  }

  function bind(t3Rows: Parameters<typeof t3ProjectsByRoot>[0]): void {
    const byRoot = t3ProjectsByRoot(t3Rows, homeDir);
    for (const row of rows()) {
      const ids = byRoot.get(rootKey(row.root)) ?? [];
      const id = ids.length === 1 ? ids[0] ?? null : null;
      if (id !== row.t3_project_id) db.run("UPDATE project_registry SET t3_project_id = ? WHERE id = ?", [id, row.id]);
    }
  }

  function sync(settings: Settings): void {
    const t3 = discoverT3Projects(settings, homeDir);
    const ops = write(() => {
      const ops: Op[] = [];
      if (!getKv(db, SEEDED_KEY)) {
        ops.push(...seed(settings, t3));
        ops.forEach(execute);
        setKv(db, SEEDED_KEY, String(now()), now());
      }
      let current = state(settings);
      const run = (change: Change) => {
        const decision = decide(current, change);
        if (!decision.ok) return;
        for (const op of decision.ops) {
          current = step(current, op);
          execute(op);
        }
        ops.push(...decision.ops);
      };
      for (const route of settings.routes.routes) {
        const root = canonical(route.root_path, homeDir);
        if (!root || current.members.some((m) => m.id === route.id && m.origin === "route")) continue;
        run({ kind: "route", id: route.id, root, name: route.name ?? route.id, known: false });
      }
      if (t3.ok && settings.config.router.discovery.t3) {
        const fresh = t3.roots.filter((root) => !current.members.some((m) => sameRoot(m.root, root)));
        const taken = [...current.members.map(({ id }) => id), ...current.aliases.map(({ id }) => id)];
        for (const project of assignIds(taken, current.members.map(({ name }) => name), fresh)) run({ kind: "register", origin: "t3", ...project });
      }
      if (t3.ok) bind(t3.rows);
      return ops;
    });
    mapNewRoots(ops, settings);
  }

  // Read-only scan of a real (non-symlinked) root: route paths, .chat-wishes files, .meetings, and the .md files of .todos folders to depth 3.
  function scan(row: Row, all: readonly Row[], route: ProjectRoute | null) {
    const map: FileMapEntry[] = [];
    const add = (kind: FileMapKind, path: string) => {
      if (!map.some((entry) => entry.kind === kind && entry.path === path)) map.push({ kind, path });
    };
    if (route) {
      add("todo_target", route.todos_path);
      add("timeline", route.timeline_path);
      add("meetings", route.notes_dir);
      add("raw_transcripts", route.raw_transcripts_dir);
    }
    const links: string[] = [];
    if (!plain(row.root, "dir")) return { map, links };
    const children = new Set(all.filter((other) => below(other.root, row.root)).map(({ root }) => rootKey(root)));
    const byKey = new Map(all.map((other) => [rootKey(other.root), other.id]));
    let budget = SCAN_BUDGET;
    const list = (dir: string): Dirent[] => {
      try {
        return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return [];
      }
    };
    const walk = (dir: string, rel: string, depth: number) => {
      for (const item of list(dir)) {
        const path = join(dir, item.name);
        const relative = rel ? `${rel}/${item.name}` : item.name;
        if (item.isSymbolicLink()) {
          if (depth > 1) continue;
          try {
            const child = byKey.get(rootKey(realpathSync(path)));
            if (child && child !== row.id) links.push(child);
          } catch {
            // A dangling link names no project.
          }
          continue;
        }
        if (!item.isDirectory() || budget-- <= 0) continue;
        if (item.name === ".todos") {
          for (const file of list(path)) if (file.isFile() && file.name.endsWith(".md")) add("todos", `${relative}/${file.name}`);
          continue;
        }
        if (depth === 1 && item.name === ".chat-wishes") {
          if (plain(join(path, "wishes.md"), "file")) add("wishes", `${relative}/wishes.md`);
          if (plain(join(path, "cache.md"), "file")) add("inbox", `${relative}/cache.md`);
          continue;
        }
        if (depth === 1 && item.name === ".meetings") {
          add("meetings", relative);
          continue;
        }
        if (item.name.startsWith(".") || item.name === "node_modules" || children.has(rootKey(path))) continue;
        if (depth < SCAN_DEPTH) walk(path, relative, depth + 1);
      }
    };
    walk(row.root, "", 1);
    return { map, links };
  }

  function buildMaps(ids: readonly string[], settings: Settings): void {
    const all = rows();
    write(() => {
      for (const id of ids) {
        const row = all.find((item) => item.id === id);
        if (!row) continue;
        const { map, links } = scan(row, all, routeFor(row, settings, homeDir));
        db.run("UPDATE project_registry SET file_map_json = ?, map_generated_at = ? WHERE id = ?", [JSON.stringify(map), now(), id]);
        for (const child of links) {
          const current = state(settings);
          if (current.members.find((m) => m.id === child)?.parentOverride !== null) continue;
          const decision = decide(current, { kind: "parent", id: child, parent: id });
          if (decision.ok) decision.ops.forEach(execute);
        }
      }
    });
  }

  function entries(all: readonly Row[]): RegistryEntry[] {
    const members = all.map(member);
    return all.map((row) => ({
      id: row.id, root: row.root, name: row.name, origin: row.origin, wishes: row.wishes === 1, t3ProjectId: row.t3_project_id,
      parentOverride: row.parent_override, parent: parentOf(members, row.id), fileMap: parseJson(FileMapSchema, row.file_map_json) ?? [],
    }));
  }

  // A cheap stamp of the T3 database, so a T3 change resyncs without waiting for the cache to expire.
  const t3Stamp = (settings: Settings) => {
    const path = defaultStateDb(settings, homeDir);
    return [path, `${path}-wal`].map((file) => {
      const stat = statSync(file, { throwIfNoEntry: false });
      return stat ? `${stat.mtimeMs}:${stat.size}` : "-";
    }).join("|");
  };

  // The registry view, synced only when settings, T3 or the registry changed, or the cache expired.
  function current(fresh = false) {
    const settings = options.settings();
    const time = now();
    const t3 = t3Stamp(settings);
    if (!fresh && cached?.settings === settings && cached.version === version && cached.t3 === t3 && cached.until > time) return cached;
    sync(settings);
    cached = { settings, until: time + CACHE_MS, version, t3, entries: entries(rows()) };
    return cached;
  }

  const list = (fresh = false) => current(fresh).entries;
  function catalog(fresh = false): CatalogProject[] {
    const view = current(fresh);
    view.catalog ??= catalogOf(view.entries, view.settings, homeDir);
    return view.catalog;
  }

  // A project by the (id, root) it was filed under: today's id, else a former id at that root or the root it moved from.
  function resolve(id: string, root?: string | null, fresh = false): CatalogProject | undefined {
    const projects = catalog(fresh);
    const direct = projects.find((project) => project.route.id === id && (!root || (project.root !== null && sameRoot(project.root, root))));
    if (direct) return direct;
    const matches = aliases().filter((alias) => alias.id === id && (!root || sameRoot(alias.root, root)));
    const [alias] = matches;
    if (!alias || matches.length > 1) return undefined;
    const project = projects.find(({ route }) => route.id === alias.project);
    if (!project || project.route.id === id || project.root === null || !sameRoot(project.root, alias.root)) return project;
    return { ...project, route: { ...project.route, id } };
  }

  // Asks the decision point and commits what it decided.
  function apply(input: Change): Decision {
    list();
    const decision = decide(state(), input);
    if (decision.ok) commit(decision.ops);
    return decision;
  }

  const byRoot = (root: string) => {
    const path = canonical(root, homeDir);
    return path ? list(true).find((entry) => sameRoot(entry.root, path)) : undefined;
  };

  return {
    list,
    catalog,
    resolve,
    // Whether a folder may be a project: canonical, inside a configured root.
    admits: (root: string) => {
      const path = canonical(root, homeDir);
      return path !== null && admitted(path, allowed(options.settings()));
    },
    // routes.yaml routes at their registry roots, for the settings view.
    routes: () => {
      const byId = new Map(list().map((entry) => [entry.id, entry]));
      return options.settings().routes.routes.map((route) => {
        const entry = byId.get(route.id);
        return entry?.origin === "route" ? routeFor(entry, options.settings(), homeDir) ?? route : route;
      });
    },
    // Why a routes.yaml route is not registered, for the settings view's path status.
    routeIssue(route: ProjectRoute): string | null {
      if (list().some((entry) => entry.id === route.id && entry.origin === "route")) return null;
      const root = canonical(route.root_path, homeDir);
      if (!root) return "Invalid folder";
      const decision = decide(state(), { kind: "route", id: route.id, root, known: false });
      return decision.ok ? null : decision.reason;
    },
    // Adds a project for a scaffold; null when the folder or id already belongs to another project.
    register(input: { root: string; name: string; origin: ProjectOrigin; id?: string }): string | null {
      const root = canonical(input.root, homeDir);
      if (!root) return null;
      const decision = apply({ kind: "register", ...input, root });
      return decision.ok ? decision.id : null;
    },
    // A folder added in Wishes: registered if new, listed in Wishes either way.
    addToWishes(name: string, rawRoot: string): "ok" | "invalid_root" | "exists" {
      const root = canonical(rawRoot, homeDir);
      if (!root || !plain(root, "dir")) return "invalid_root";
      const decision = apply({ kind: "register", origin: "manual", root, name, wishes: true });
      return decision.ok ? "ok" : decision.code === "outside" ? "invalid_root" : "exists";
    },
    remove: (id: string) => apply({ kind: "unroute", id }).ok,
    // Removable in Wishes: added by hand (its other memberships stay), or a T3 project T3 no longer lists.
    removeRoot(root: string): boolean {
      const entry = byRoot(root);
      return entry !== undefined && apply({ kind: "unwish", id: entry.id }).ok;
    },
    checkRoutes(previous: readonly ProjectRoute[], next: readonly ProjectRoute[]): string | null {
      list();
      return planRoutes(state(), routeRoots(previous), routeRoots(next)).conflict;
    },
    // A settings save: a changed root moves its route project, a new route registers, a removed one keeps its other memberships.
    applyRoutes(previous: readonly ProjectRoute[], next: readonly ProjectRoute[]): void {
      list();
      const plan = planRoutes(state(), routeRoots(previous), routeRoots(next));
      if (plan.conflict) throw new RegistryConflictError(plan.conflict);
      commit(plan.ops);
    },
    setParent: (id: string, parent: string | null) => apply({ kind: "parent", id, parent }).ok,
    regenerateMap: (id: string) => buildMaps([id], options.settings()),
  };

  function routeRoots(routes: readonly ProjectRoute[]): RouteRoot[] {
    return routes.map(({ id, name, root_path }) => ({ id, name: name ?? id, root: canonical(root_path, homeDir) }));
  }

}

export type ProjectRegistry = ReturnType<typeof createProjectRegistry>;
