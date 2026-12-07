import { type Database } from "bun:sqlite";
import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type ProjectRoute, SlugIdSchema } from "@pa/shared";
import {
  canonicalAllowedRoots,
  confineNew,
  hasGitPathSegment,
  isExactWithin,
  isLiveConfined,
  isPlainPath,
  normalizeLexical,
} from "@pa/shared/paths";
import { z } from "zod";
import { defaultStateDb, t3ProjectsByRoot } from "../threads/binding";
import { assignIds, below, canonical, type CatalogProject, catalogOf, discoverT3Projects, rootKey, routeFor, sameRoot } from "./catalog";
import { computeEffectiveMap, type EffectiveMap, isInsidePaDir } from "./fileMap";
import { type Settings } from "./settings";
import { getKv, setKv } from "./state";

export type FileMapKind = "todos" | "todo_target" | "wishes" | "inbox" | "timeline" | "meetings" | "raw_transcripts";
export type FileMapEntry = { kind: FileMapKind; path: string };
export type ProjectOrigin = "route" | "t3" | "manual";
export type T3Status = "verified" | "ambiguous" | "missing";
export type RegistryEntry = {
  id: string;
  root: string;
  name: string;
  origin: ProjectOrigin;
  wishes: boolean;
  t3ProjectId: string | null;
  t3Status: T3Status;
  parentOverride: string | null;
  parent: string | null;
  fileMap: FileMapEntry[];
};

// What the decision point sees of each project; `t3Status` tracks whether T3 has 1, 2+, or 0 live projects on the folder.
export type Member = {
  id: string;
  root: string;
  name: string;
  origin: ProjectOrigin;
  t3Status: T3Status;
  wishes: boolean;
  parentOverride: string | null;
};
export type Alias = { id: string; root: string; project: string };
export type RegistryState = {
  members: readonly Member[];
  aliases: readonly Alias[];
  allowed: readonly string[];
  t3Readable?: boolean;
};
export type Change =
  | { kind: "register"; root: string; origin: ProjectOrigin; id?: string; name?: string; wishes?: boolean }
  | { kind: "route"; id: string; root: string; known: boolean; name?: string }
  | { kind: "unroute"; id: string }
  | { kind: "unwish"; id: string }
  | { kind: "parent"; id: string; parent: string | null };
export type Op =
  | { op: "insert"; id: string; root: string; name: string; origin: ProjectOrigin }
  | { op: "move"; id: string; from: string; root: string; name?: string }
  | { op: "name"; id: string; name: string }
  | { op: "origin"; id: string; origin: ProjectOrigin }
  | { op: "wishes"; id: string; on: boolean }
  | { op: "alias"; id: string; root: string; project: string }
  | { op: "parent"; id: string; parent: string | null }
  | { op: "delete"; id: string };
export type Refusal = { ok: false; code: "outside" | "owned" | "id_taken" | "exists" | "cycle" | "unknown"; reason: string };
export type Decision = { ok: true; id: string; ops: Op[] } | Refusal;

type Row = {
  id: string; root: string; name: string; origin: ProjectOrigin; wishes: number; t3_project_id: string | null;
  t3_status: T3Status; parent_override: string | null; file_map_json: string | null;
};
type RouteRoot = { id: string; root: string | null; name?: string };

const LEGACY_MANUAL_KEY = "automations.chat_wishes.projects";
const SEEDED_KEY = "project_registry.seeded";
const ALLOWANCES_SEEDED_KEY = "file_write_allowances.seeded";
const PENDING_ROUTES_KEY = "project_registry.pending_routes";
const T3_SEEN_KEY = "project_registry.t3_seen";
const CACHE_MS = 60_000;
const SCAN_DEPTH = 3;
const SCAN_BUDGET = 2000;

const OriginSchema = z.enum(["route", "t3", "manual"]);
const OpSchema: z.ZodType<Op> = z.discriminatedUnion("op", [
  z.object({ op: z.literal("insert"), id: z.string(), root: z.string(), name: z.string(), origin: OriginSchema }),
  z.object({ op: z.literal("move"), id: z.string(), from: z.string(), root: z.string(), name: z.string().optional() }),
  z.object({ op: z.literal("name"), id: z.string(), name: z.string() }),
  z.object({ op: z.literal("origin"), id: z.string(), origin: OriginSchema }),
  z.object({ op: z.literal("wishes"), id: z.string(), on: z.boolean() }),
  z.object({ op: z.literal("alias"), id: z.string(), root: z.string(), project: z.string() }),
  z.object({ op: z.literal("parent"), id: z.string(), parent: z.string().nullable() }),
  z.object({ op: z.literal("delete"), id: z.string() }),
]);
const PendingRoutesSchema = z.object({ routesHash: z.string(), ops: z.array(OpSchema) });
const FileMapSchema = z.array(z.object({
  kind: z.enum(["todos", "todo_target", "wishes", "inbox", "timeline", "meetings", "raw_transcripts"]), path: z.string(),
}));
const ManualSchema = z.array(z.object({ name: z.string().min(1), root: z.string().min(1) }));
const FiledSchema = z.object({ root: z.string(), route: z.object({ id: z.string() }) });

export const routesHash = (routes: Settings["routes"]) => Bun.CryptoHasher.hash("sha256", JSON.stringify(routes), "hex");

const hasLiveT3 = (member: Pick<Member, "t3Status">) => member.t3Status === "verified" || member.t3Status === "ambiguous";

// Physical confinement: exact-case containment inside canonical allowed roots, never targeting '.git'.
export const admitted = (root: string, allowed: readonly string[], allowEqual = true) =>
  !hasGitPathSegment(root) && allowed.some((parent) => allowEqual ? isExactWithin(root, parent) : root !== parent && isExactWithin(root, parent));

function parseJson<T>(schema: z.ZodType<T>, json: string | null): T | undefined {
  try {
    return schema.safeParse(JSON.parse(json ?? "null")).data;
  } catch {
    return undefined;
  }
}

// The effective parent: a valid override ("" = explicit top-level), else the nearest registered ancestor (tie-broken deterministically by id).
export function parentOf(members: readonly Member[], id: string): string | null {
  const member = members.find((item) => item.id === id);
  if (!member) return null;
  const override = member.parentOverride;
  if (override === "") return null;
  if (override && override !== id && members.some((item) => item.id === override)) return override;
  return members
    .filter((other) => below(member.root, other.root))
    .sort((a, b) => b.root.length - a.root.length || a.id.localeCompare(b.id))[0]?.id ?? null;
}

// All member ids that participate in a cycle under `parentOf`.
export function cycleNodes(members: readonly Member[]): Set<string> {
  const inCycle = new Set<string>();
  for (const member of members) {
    const trail: string[] = [];
    const index = new Map<string, number>();
    for (let cursor: string | null = member.id; cursor; cursor = parentOf(members, cursor)) {
      const seenAt = index.get(cursor);
      if (seenAt !== undefined) {
        for (let i = seenAt; i < trail.length; i++) inCycle.add(trail[i]!);
        break;
      }
      if (inCycle.has(cursor)) break;
      index.set(cursor, trail.length);
      trail.push(cursor);
    }
  }
  return inCycle;
}

function breakCycles(members: readonly Member[]): Op[] {
  const ops: Op[] = [];
  let current = members;
  while (true) {
    const cycle = cycleNodes(current);
    const targets = [...cycle].filter((id) => current.find((m) => m.id === id)?.parentOverride !== null).sort();
    if (targets.length === 0) break;
    for (const id of targets) {
      ops.push({ op: "parent", id, parent: null });
      current = current.map((m) => m.id === id ? { ...m, parentOverride: null } : m);
    }
  }
  return ops;
}

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ ok: false, code, reason });

// Whether an existing member can be viewed, added, or removed in Wishes under current T3 readability.
export function wishesEligible(member: { origin: ProjectOrigin; t3Status: T3Status }, t3Readable: boolean): boolean {
  if (member.t3Status === "ambiguous") return false;
  if (!t3Readable) return member.origin !== "t3" && member.t3Status === "missing";
  return true;
}

// The one decision point for membership, identity and nesting; every registry write asks it first.
export function decide(state: RegistryState, change: Change, opts?: { breakCycles?: boolean }): Decision {
  const byId = (id: string) => state.members.find((member) => member.id === id);
  const t3Readable = state.t3Readable ?? true;
  const withCycleBreaks = (id: string, baseOp: Op): Decision => {
    if (opts?.breakCycles === false) return { ok: true, id, ops: [baseOp] };
    const trial = step(state, baseOp);
    return { ok: true, id, ops: [baseOp, ...breakCycles(trial.members)] };
  };
  if (change.kind === "parent") {
    if (!byId(change.id)) return refuse("unknown", `Unknown project "${change.id}"`);
    if (change.parent === "") {
      return { ok: true, id: change.id, ops: [{ op: "parent", id: change.id, parent: "" }] };
    }
    if (change.parent !== null && (change.parent === change.id || !byId(change.parent))) return refuse("unknown", `Unknown parent "${change.parent}"`);
    const trial = state.members.map((member) => member.id === change.id ? { ...member, parentOverride: change.parent } : member);
    if (cycleNodes(trial).has(change.id)) {
      const reason = change.parent === null
        ? `Clearing parent override on "${change.id}" would create a nesting cycle`
        : `"${change.parent}" is nested inside "${change.id}"`;
      return refuse("cycle", reason);
    }
    return { ok: true, id: change.id, ops: [{ op: "parent", id: change.id, parent: change.parent }] };
  }
  if (change.kind === "unroute" || change.kind === "unwish") {
    const member = byId(change.id);
    const done = (...ops: Op[]): Decision => ({ ok: true, id: change.id, ops });
    if (!member) return done();
    if (change.kind === "unroute") {
      if (member.origin !== "route") return done();
      if (!admitted(member.root, state.allowed, false)) return withCycleBreaks(member.id, { op: "delete", id: member.id });
      if (hasLiveT3(member)) return done({ op: "origin", id: member.id, origin: "t3" });
      if (member.wishes) return done({ op: "origin", id: member.id, origin: "manual" });
      if (!t3Readable) return done({ op: "origin", id: member.id, origin: "t3" });
      return withCycleBreaks(member.id, { op: "delete", id: member.id });
    }
    if (!wishesEligible(member, t3Readable)) return refuse("unknown", `${member.root} was not added by hand`);
    if (member.wishes) {
      if (member.origin === "manual" && hasLiveT3(member)) {
        return done({ op: "wishes", id: member.id, on: false }, { op: "origin", id: member.id, origin: "t3" });
      }
      if ((member.origin === "manual" || (member.origin === "t3" && t3Readable)) && member.t3Status === "missing") {
        return withCycleBreaks(member.id, { op: "delete", id: member.id });
      }
      return done({ op: "wishes", id: member.id, on: false });
    }
    if (member.origin === "t3" && member.t3Status === "missing" && t3Readable) {
      return withCycleBreaks(member.id, { op: "delete", id: member.id });
    }
    return refuse("unknown", `${member.root} was not added by hand`);
  }
  const { root } = change;
  const origin = change.kind === "route" ? "route" : change.origin;
  if (change.id !== undefined && !SlugIdSchema.safeParse(change.id).success) {
    return refuse("unknown", `Invalid project id "${change.id}"`);
  }
  if (!admitted(root, state.allowed, true)) return refuse("outside", `${root} is outside the configured roots`);
  const owner = state.members.find((member) => sameRoot(member.root, root));
  if (origin !== "route" && owner?.origin !== "route" && !admitted(root, state.allowed, false)) {
    return refuse("outside", `${root} is outside the configured roots`);
  }
  if (owner && (change.id === undefined || owner.id === change.id)) {
    if (change.kind === "route" && change.known && owner.origin === "route" && owner.root !== root) {
      return withCycleBreaks(owner.id, { op: "move", id: owner.id, from: owner.root, root, ...(change.name !== undefined ? { name: change.name } : {}) });
    }
    const ops: Op[] = [];
    if (origin === "route" && owner.origin !== "route") ops.push({ op: "origin", id: owner.id, origin: "route" });
    if (change.kind === "route" && change.name !== undefined && change.name !== owner.name) {
      ops.push({ op: "name", id: owner.id, name: change.name });
    }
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
    return withCycleBreaks(id, { op: "move", id, from: holder.root, root, ...(change.name !== undefined ? { name: change.name } : {}) });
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
      return {
        ...state,
        members: [...state.members, { id: op.id, root: op.root, name: op.name, origin: op.origin, t3Status: "missing", wishes: false, parentOverride: null }],
      };
    case "move": {
      const same = sameRoot(op.from, op.root);
      return {
        ...members((m) => m.id === op.id ? { ...m, root: op.root, name: op.name ?? m.name, t3Status: same ? m.t3Status : "missing" } : m),
        aliases: same ? state.aliases : [...state.aliases, { id: op.id, root: op.from, project: op.id }],
      };
    }
    case "name":
      return members((m) => m.id === op.id ? { ...m, name: op.name } : m);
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

// A settings save as ops: unroutes first, then moves (vacated targets first), then new/unchanged routes; invalid new/changed roots fail closed.
export function planRoutes(state: RegistryState, previous: readonly RouteRoot[], next: readonly RouteRoot[]): { ops: Op[]; conflict: string | null } {
  const before = new Map(previous.map(({ id, root }) => [id, root && rootKey(root)]));
  const kept = new Set(next.map(({ id }) => id));
  const ops: Op[] = [];
  let current = state;
  const run = (change: Change): Refusal | null => {
    const decision = decide(current, change, { breakCycles: false });
    if (!decision.ok) return decision;
    for (const op of decision.ops) current = step(current, op);
    ops.push(...decision.ops);
    return null;
  };
  for (const { id } of previous) if (!kept.has(id)) run({ kind: "unroute", id });
  for (const { id, root } of next) {
    if (root === null && (!before.has(id) || before.get(id) !== null)) return { ops, conflict: "Invalid folder" };
  }
  const pendingMoves: (RouteRoot & { root: string })[] = [];
  const rest: RouteRoot[] = [];
  for (const item of next) {
    if (item.root === null) continue;
    const holder = current.members.find((m) => m.id === item.id);
    if (before.has(item.id) && holder?.origin === "route" && holder.root !== item.root) {
      pendingMoves.push({ ...item, root: item.root });
    } else {
      rest.push(item);
    }
  }
  while (pendingMoves.length > 0) {
    const idx = pendingMoves.findIndex((item) => decide(current, { kind: "route", id: item.id, root: item.root, name: item.name, known: true }, { breakCycles: false }).ok);
    if (idx === -1) {
      const blocked = pendingMoves[0]!;
      const refused = run({ kind: "route", id: blocked.id, root: blocked.root, name: blocked.name, known: true });
      return { ops, conflict: refused?.reason ?? "Route conflict" };
    }
    const [move] = pendingMoves.splice(idx, 1);
    if (move) run({ kind: "route", id: move.id, root: move.root, name: move.name, known: true });
  }
  for (const { id, root, name } of rest) {
    if (!root) continue;
    const refused = run({ kind: "route", id, root, name, known: before.has(id) });
    if (refused && before.get(id) !== rootKey(root)) return { ops, conflict: refused.reason };
  }
  const repairs = breakCycles(current.members);
  for (const op of repairs) current = step(current, op);
  ops.push(...repairs);
  return { ops, conflict: null };
}

export class RegistryConflictError extends Error {}

export function createProjectRegistry(options: { db: Database; settings: () => Settings; homeDir?: string; now?: () => number }) {
  const { db, homeDir, now = Date.now } = options;
  let version = 0;
  let lastT3Readable = true;
  let cached: { settings: Settings; until: number; version: number; t3: string; entries: RegistryEntry[]; catalog?: CatalogProject[] } | undefined;

  const rows = () => db.query<Row, []>(`SELECT id, root, name, origin, wishes, t3_project_id, t3_status, parent_override, file_map_json
    FROM project_registry ORDER BY root`).all();
  const aliases = () => db.query<Alias, []>("SELECT id, root, project_id AS project FROM project_alias ORDER BY id, root").all();
  const member = (row: Row): Member => ({
    id: row.id, root: row.root, name: row.name, origin: row.origin, t3Status: row.t3_status, wishes: row.wishes === 1, parentOverride: row.parent_override,
  });
  const allowed = (settings: Settings) => canonicalAllowedRoots(settings.config, homeDir);
  const state = (settings = options.settings(), t3Readable = lastT3Readable): RegistryState => ({
    members: rows().map(member), aliases: aliases(), allowed: allowed(settings), t3Readable,
  });
  const totalChanges = () => db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;

  // Runs writes in one transaction and invalidates the cache only when a row changed.
  function write<T>(work: () => T): T {
    const before = totalChanges();
    const result = db.transaction(work)();
    if (totalChanges() !== before) version++;
    return result;
  }

  // Drops scanned paths now owned by a newly registered or moved child project from any ancestor's stored file map, preserving explicit route paths.
  function pruneChildFromAncestors(childRoot: string, settings: Settings): void {
    for (const row of db.query<{ id: string; root: string; name: string; origin: ProjectOrigin; file_map_json: string }, []>(
      "SELECT id, root, name, origin, file_map_json FROM project_registry WHERE file_map_json IS NOT NULL",
    ).all()) {
      if (!below(childRoot, row.root)) continue;
      const entries = parseJson(FileMapSchema, row.file_map_json);
      if (!entries) continue;
      const route = row.origin === "route" ? routeFor(row, settings, homeDir) : null;
      const explicit = route ? new Set([
        `todo_target:${route.todos_path}`,
        `timeline:${route.timeline_path}`,
        `meetings:${route.notes_dir}`,
        `raw_transcripts:${route.raw_transcripts_dir}`,
      ]) : null;
      const kept = entries.filter(({ kind, path }) => {
        if (explicit?.has(`${kind}:${path}`)) return true;
        const full = normalizeLexical(join(row.root, path), homeDir);
        return !sameRoot(full, childRoot) && !below(full, childRoot);
      });
      if (kept.length !== entries.length) {
        db.run("UPDATE project_registry SET file_map_json = ? WHERE id = ?", [JSON.stringify(kept), row.id]);
      }
    }
  }

  function execute(op: Op, settings = options.settings()): void {
    switch (op.op) {
      case "insert": {
        const res = db.run(`INSERT OR IGNORE INTO project_registry (id, root, root_key, name, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [op.id, op.root, rootKey(op.root), op.name, op.origin, now()]);
        if (res.changes > 0) pruneChildFromAncestors(op.root, settings);
        return;
      }
      case "move":
        if (sameRoot(op.from, op.root)) {
          db.run(`UPDATE project_registry SET root = ?, name = COALESCE(?, name),
            file_map_json = NULL, map_generated_at = NULL WHERE id = ?`, [op.root, op.name ?? null, op.id]);
        } else {
          db.run(`UPDATE project_registry SET root = ?, root_key = ?, name = COALESCE(?, name), t3_project_id = NULL, t3_status = 'missing',
            file_map_json = NULL, map_generated_at = NULL WHERE id = ?`, [op.root, rootKey(op.root), op.name ?? null, op.id]);
          db.run("DELETE FROM file_write_allowances WHERE project_id = ?", [op.id]);
          db.run("INSERT OR IGNORE INTO project_alias (id, root, root_key, project_id) VALUES (?, ?, ?, ?)", [op.id, op.from, rootKey(op.from), op.id]);
        }
        pruneChildFromAncestors(op.root, settings);
        return;
      case "name":
        db.run("UPDATE project_registry SET name = ? WHERE id = ? AND name != ?", [op.name, op.id, op.name]);
        return;
      case "origin":
        if (op.origin === "route") {
          db.run("UPDATE project_registry SET origin = ?, file_map_json = NULL, map_generated_at = NULL WHERE id = ? AND origin != ?", [op.origin, op.id, op.origin]);
        } else {
          db.run("UPDATE project_registry SET origin = ? WHERE id = ? AND origin != ?", [op.origin, op.id, op.origin]);
        }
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
        db.run("DELETE FROM project_parent_suggestions WHERE project_id = ? OR suggested_parent_id = ?", [op.id, op.id]);
        db.run("DELETE FROM file_write_allowances WHERE project_id = ?", [op.id]);
        db.run("DELETE FROM project_alias WHERE project_id = ?", [op.id]);
        db.run("DELETE FROM project_registry WHERE id = ?", [op.id]);
        return;
    }
  }

  const insertedListeners = new Set<(ids: readonly string[]) => void>();
  function notifyInserted(ops: readonly Op[]): void {
    const ids = [...new Set(ops.filter((op): op is Extract<Op, { op: "insert" }> => op.op === "insert").map(({ id }) => id))];
    if (ids.length === 0) return;
    for (const listener of insertedListeners) {
      try {
        listener(ids);
      } catch {
        // Listener errors never break registry mutations.
      }
    }
  }

  // Defers map scanning during a T3 outage on T3-backed registries so parent maps never swallow undiscovered T3 children.
  const t3Deferred = (settings: Settings, t3Ok: boolean) =>
    !t3Ok && settings.config.router.discovery.t3 && (getKv(db, T3_SEEN_KEY) !== null ||
      db.query<{ ok: number }, []>("SELECT 1 AS ok FROM project_registry WHERE origin = 't3' OR t3_status != 'missing' LIMIT 1").get() !== null);

  // Maps any project whose file_map_json is NULL; best-effort so a map error never rolls back a committed write.
  function mapUnmapped(settings: Settings, t3Ok = lastT3Readable): void {
    try {
      if (t3Deferred(settings, t3Ok)) return;
      const unmapped = db.query<{ id: string }, []>("SELECT id FROM project_registry WHERE file_map_json IS NULL").all().map(({ id }) => id);
      if (unmapped.length) buildMaps(unmapped, settings, { seedLinks: true });
    } catch {
      // Unmapped rows self-heal on next sync via file_map_json IS NULL.
    }
  }

  function commit(ops: readonly Op[], settings = options.settings()): void {
    write(() => ops.forEach((op) => execute(op, settings)));
    mapUnmapped(settings);
    notifyInserted(ops);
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

  // Once ever: routes, today's T3 slugs (renamed to the newest valid filed id per root), former filed ids as aliases, the legacy Wishes list.
  function seed(settings: Settings, t3: ReturnType<typeof discoverT3Projects>, initial = state(settings, t3.ok)): { ops: Op[]; next: RegistryState } {
    let current = initial;
    const ops: Op[] = [];
    const run = (change: Change) => {
      const decision = decide(current, change);
      if (!decision.ok) return null;
      for (const op of decision.ops) current = step(current, op);
      ops.push(...decision.ops);
      return decision.id;
    };
    const addAlias = (id: string, root: string, project: string) => {
      if (project === id || current.aliases.some((alias) => alias.id === id && sameRoot(alias.root, root))) return;
      const op: Op = { op: "alias", id, root, project };
      current = step(current, op);
      ops.push(op);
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
    for (const { id, root } of filed) {
      if (SlugIdSchema.safeParse(id).success && !newest.has(rootKey(root))) newest.set(rootKey(root), id);
    }
    const ids = taken();
    const displaced: { slug: string; root: string; project: string }[] = [];
    for (const project of found) {
      const id = newest.get(rootKey(project.root));
      if (id && id !== project.id && !ids.has(id) && !found.some((other) => other.id === id)) {
        displaced.push({ slug: project.id, root: project.root, project: id });
        project.id = id;
      }
      ids.add(project.id);
    }
    for (const project of found) run({ kind: "register", origin: "t3", ...project });
    for (const { slug, root, project } of displaced) {
      if (current.members.some((m) => m.id === project && sameRoot(m.root, root))) addAlias(slug, root, project);
    }
    for (const { id, root } of filed) {
      const owner = current.members.find((m) => sameRoot(m.root, root));
      if (owner?.id === id) continue;
      const validId = SlugIdSchema.safeParse(id).success;
      const project = owner?.id ?? (isPlainPath(root, "dir")
        ? (validId ? run({ kind: "register", origin: "t3", root, id, name: basename(root) }) : null)
          ?? run({ kind: "register", origin: "t3", root, name: basename(root) })
        : null);
      if (project) addAlias(id, root, project);
    }
    for (const { name, root: raw } of parseJson(ManualSchema, getKv(db, LEGACY_MANUAL_KEY)) ?? []) {
      const root = canonical(raw, homeDir);
      if (root) run({ kind: "register", origin: "manual", root, name, wishes: true });
    }
    return { ops, next: current };
  }

  function bind(t3Rows: Parameters<typeof t3ProjectsByRoot>[0]): void {
    const byRoot = t3ProjectsByRoot(t3Rows, homeDir);
    for (const row of rows()) {
      const ids = byRoot.get(rootKey(row.root)) ?? [];
      const status: T3Status = ids.length === 1 ? "verified" : ids.length > 1 ? "ambiguous" : "missing";
      const id = status === "verified" ? ids[0] ?? null : null;
      if (id !== row.t3_project_id || status !== row.t3_status) {
        db.run("UPDATE project_registry SET t3_project_id = ?, t3_status = ? WHERE id = ?", [id, status, row.id]);
      }
    }
  }

  function computeSync(settings: Settings, t3: ReturnType<typeof discoverT3Projects>, initial: RegistryState): { ops: Op[]; next: RegistryState } {
    let current = initial;
    const ops: Op[] = [];
    const run = (change: Change) => {
      const decision = decide(current, change);
      if (!decision.ok) return;
      for (const op of decision.ops) current = step(current, op);
      ops.push(...decision.ops);
    };
    const routeIds = new Set(settings.routes.routes.map(({ id }) => id));
    for (const item of [...current.members]) {
      if (item.origin === "route" && !routeIds.has(item.id)) run({ kind: "unroute", id: item.id });
    }
    for (const route of settings.routes.routes) {
      const root = canonical(route.root_path, homeDir);
      if (!root) continue;
      const existing = current.members.find((m) => m.id === route.id && m.origin === "route");
      if (existing) {
        const nextName = route.name ?? route.id;
        if (sameRoot(existing.root, root) && existing.name !== nextName) {
          run({ kind: "route", id: route.id, root: existing.root, name: nextName, known: true });
        }
        continue;
      }
      run({ kind: "route", id: route.id, root, name: route.name ?? route.id, known: false });
    }
    if (t3.ok && settings.config.router.discovery.t3) {
      const fresh = t3.roots.filter((root) => !current.members.some((m) => sameRoot(m.root, root)));
      const taken = [...current.members.map(({ id }) => id), ...current.aliases.map(({ id }) => id)];
      for (const project of assignIds(taken, current.members.map(({ name }) => name), fresh)) run({ kind: "register", origin: "t3", ...project });
    }
    return { ops, next: current };
  }

  const deletePendingRoutes = () => db.run("DELETE FROM kv_state WHERE key = ?", [PENDING_ROUTES_KEY]);
  const readPendingRoutes = () => parseJson(PendingRoutesSchema, getKv(db, PENDING_ROUTES_KEY));

  function sync(settings: Settings): void {
    const t3 = discoverT3Projects(settings, homeDir);
    lastT3Readable = t3.ok;
    const wasSeeded = getKv(db, SEEDED_KEY) !== null;
    const postSeedOps: Op[] = [];
    write(() => {
      if (!wasSeeded) {
        const seeded = seed(settings, t3, state(settings, t3.ok));
        seeded.ops.forEach((op) => execute(op, settings));
        setKv(db, SEEDED_KEY, String(now()), now());
      }
      const pendingRaw = getKv(db, PENDING_ROUTES_KEY);
      if (pendingRaw !== null) {
        const pending = parseJson(PendingRoutesSchema, pendingRaw);
        if (pending && pending.routesHash === routesHash(settings.routes)) {
          pending.ops.forEach((op) => execute(op, settings));
          if (wasSeeded) postSeedOps.push(...pending.ops);
        }
        deletePendingRoutes();
      }
      if (t3.ok && !getKv(db, T3_SEEN_KEY)) setKv(db, T3_SEEN_KEY, String(now()), now());
      if (t3.ok) bind(t3.rows);
      const synced = computeSync(settings, t3, state(settings, t3.ok));
      synced.ops.forEach((op) => execute(op, settings));
      if (wasSeeded) postSeedOps.push(...synced.ops);
      if (t3.ok) bind(t3.rows);
      if (!getKv(db, ALLOWANCES_SEEDED_KEY)) {
        const time = now();
        const routeIds = new Set(rows().filter((r) => r.origin === "route").map((r) => r.id));
        for (const route of settings.routes.routes) {
          if (!routeIds.has(route.id)) continue;
          for (const rel of [route.todos_path, route.timeline_path]) {
            if (!isInsidePaDir(rel)) {
              db.run("INSERT OR IGNORE INTO file_write_allowances (project_id, rel_path, created_at) VALUES (?, ?, ?)",
                [route.id, rel, time]);
            }
          }
        }
        setKv(db, ALLOWANCES_SEEDED_KEY, String(time), time);
      }
    });
    mapUnmapped(settings, t3.ok);
    notifyInserted(postSeedOps);
  }

  // Read-only scan of a live-confined root: explicit route paths only for route-origin entries, plus disk-only .todos, .chat-wishes, and .meetings.
  function scan(row: Row, all: readonly Row[], settings: Settings) {
    const map: FileMapEntry[] = [];
    const links: string[] = [];
    if (!isLiveConfined(row.root, allowed(settings), { requireDir: false, allowEqual: row.origin === "route", homeDir })) return { map, links };
    const add = (kind: FileMapKind, path: string) => {
      if (!map.some((entry) => entry.kind === kind && entry.path === path)) map.push({ kind, path });
    };
    const route = row.origin === "route" ? routeFor(row, settings, homeDir) : null;
    if (route) {
      add("todo_target", route.todos_path);
      add("timeline", route.timeline_path);
      add("meetings", route.notes_dir);
      add("raw_transcripts", route.raw_transcripts_dir);
    }
    if (!isPlainPath(row.root, "dir")) return { map, links };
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
        if (children.has(rootKey(path))) continue;
        if (item.name === ".todos") {
          for (const file of list(path)) {
            if (!file.isFile() || !file.name.endsWith(".md")) continue;
            add("todos", `${relative}/${file.name}`);
            if (depth === 1 && file.name === "README.md" && !map.some((entry) => entry.kind === "todo_target")) {
              add("todo_target", `${relative}/${file.name}`);
            }
          }
          continue;
        }
        if (depth === 1 && item.name === ".chat-wishes") {
          if (isPlainPath(join(path, "wishes.md"), "file")) add("wishes", `${relative}/wishes.md`);
          if (isPlainPath(join(path, "cache.md"), "file")) add("inbox", `${relative}/cache.md`);
          continue;
        }
        if (depth === 1 && item.name === ".meetings") {
          add("meetings", relative);
          if (isPlainPath(join(path, "timeline.md"), "file")) add("timeline", `${relative}/timeline.md`);
          if (isPlainPath(join(path, "raw"), "dir")) add("raw_transcripts", `${relative}/raw`);
          continue;
        }
        if (item.name.startsWith(".") || item.name === "node_modules") continue;
        if (depth < SCAN_DEPTH) walk(path, relative, depth + 1);
      }
    };
    walk(row.root, "", 1);
    if (!map.some((entry) => entry.kind === "todo_target")) {
      const readme = map
        .filter((entry) => entry.kind === "todos" && basename(entry.path) === "README.md")
        .sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path))[0];
      if (readme) add("todo_target", readme.path);
    }
    return { map, links };
  }

  function buildMaps(ids: readonly string[], settings: Settings, opts: { seedLinks: boolean }): void {
    const all = rows();
    write(() => {
      for (const id of ids) {
        const row = all.find((item) => item.id === id);
        if (!row) continue;
        const { map, links } = scan(row, all, settings);
        db.run("UPDATE project_registry SET file_map_json = ?, map_generated_at = ? WHERE id = ?", [JSON.stringify(map), now(), id]);
        if (!opts.seedLinks) continue;
        for (const child of links) {
          const current = state(settings);
          if (current.members.find((m) => m.id === child)?.parentOverride !== null) continue;
          const decision = decide(current, { kind: "parent", id: child, parent: id });
          if (decision.ok) decision.ops.forEach((op) => execute(op, settings));
        }
      }
    });
  }

  function entries(all: readonly Row[]): RegistryEntry[] {
    const members = all.map(member);
    return all.map((row) => ({
      id: row.id, root: row.root, name: row.name, origin: row.origin, wishes: row.wishes === 1,
      t3ProjectId: row.t3_project_id, t3Status: row.t3_status,
      parentOverride: row.parent_override, parent: parentOf(members, row.id), fileMap: parseJson(FileMapSchema, row.file_map_json) ?? [],
    }));
  }

  // A cheap stamp of the T3 database, so a T3 change resyncs without waiting for the cache to expire.
  const t3Stamp = (settings: Settings) => {
    const path = defaultStateDb(settings, homeDir);
    return [path, `${path}-wal`].map((file) => {
      try {
        const stat = statSync(file, { throwIfNoEntry: false });
        return stat ? `${stat.mtimeMs}:${stat.size}` : "-";
      } catch {
        return "unreadable";
      }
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

  const overlayT3 = (current: RegistryState, byRoot: Map<string, string[]>): RegistryState => ({
    ...current,
    members: current.members.map((m) => {
      const ids = byRoot.get(rootKey(m.root)) ?? [];
      const t3Status: T3Status = ids.length === 1 ? "verified" : ids.length > 1 ? "ambiguous" : "missing";
      return t3Status === m.t3Status ? m : { ...m, t3Status };
    }),
  });

  // Pure read-only catalog preview: computes seed + sync in memory with zero SQL writes or map scans.
  function previewCatalog(): CatalogProject[] {
    const settings = options.settings();
    const t3 = discoverT3Projects(settings, homeDir);
    const byRoot = t3.ok ? t3ProjectsByRoot(t3.rows, homeDir) : null;
    let preview = state(settings, t3.ok);
    if (!getKv(db, SEEDED_KEY)) preview = seed(settings, t3, preview).next;
    const pending = readPendingRoutes();
    if (pending && pending.routesHash === routesHash(settings.routes)) {
      for (const op of pending.ops) preview = step(preview, op);
    }
    if (byRoot) preview = overlayT3(preview, byRoot);
    preview = computeSync(settings, t3, preview).next;
    if (byRoot) preview = overlayT3(preview, byRoot);
    const storedMaps = new Map(rows().map((r) => [r.id, parseJson(FileMapSchema, r.file_map_json) ?? []]));
    const previewEntries: RegistryEntry[] = preview.members.map((m) => ({
      id: m.id, root: m.root, name: m.name, origin: m.origin, wishes: m.wishes,
      t3ProjectId: null, t3Status: m.t3Status, parentOverride: m.parentOverride,
      parent: parentOf(preview.members, m.id), fileMap: storedMaps.get(m.id) ?? [],
    }));
    return catalogOf(previewEntries, settings, homeDir);
  }

  // A project by the (id, root) it was filed under: lexical direct/alias match first, else canonical fallback.
  function resolve(id: string, root?: string | null, fresh = false): CatalogProject | undefined {
    const projects = catalog(fresh);
    const allAliases = aliases();
    const matchTarget = (target: string | null): CatalogProject | undefined => {
      const direct = projects.find((project) => project.route.id === id && (!target || (project.root !== null && sameRoot(project.root, target))));
      if (direct) return direct;
      const matches = allAliases.filter((alias) => alias.id === id && (!target || sameRoot(alias.root, target)));
      const projectIds = [...new Set(matches.map((alias) => alias.project))];
      if (projectIds.length !== 1) return undefined;
      return projects.find(({ route }) => route.id === projectIds[0]);
    };
    if (!root) return matchTarget(null);
    const lexical = normalizeLexical(root, homeDir);
    const byLexical = matchTarget(lexical);
    if (byLexical) return byLexical;
    const real = canonical(root, homeDir);
    return real !== null && !sameRoot(real, lexical) ? matchTarget(real) : undefined;
  }

  // Asks the decision point and commits what it decided.
  function apply(input: Change, settings = options.settings()): Decision {
    list();
    const decision = decide(state(settings), input);
    if (decision.ok) commit(decision.ops, settings);
    return decision;
  }

  const byRoot = (root: string) => {
    const all = list(true);
    const lexical = normalizeLexical(root, homeDir);
    const exact = all.find((entry) => sameRoot(entry.root, lexical));
    if (exact) return exact;
    const real = canonical(root, homeDir);
    return real ? all.find((entry) => sameRoot(entry.root, real)) : undefined;
  };

  return {
    list,
    t3Readable: () => {
      list();
      return lastT3Readable;
    },
    catalog,
    previewCatalog,
    resolve,
    byRoot,
    // All currently reserved ids (members plus former aliases), for conflict-free scaffolding.
    reservedIds: () => {
      list(true);
      const currentState = state();
      return new Set([...currentState.members.map(({ id }) => id), ...currentState.aliases.map(({ id }) => id)]);
    },
    // Dry-run check of a registration without writing.
    checkRegister(input: { root: string; name: string; origin: ProjectOrigin; id?: string }): Decision {
      list(true);
      const root = confineNew(input.root, allowed(options.settings()), { homeDir });
      if (!root) return refuse("outside", `${input.root} is outside the configured roots`);
      return decide(state(), { kind: "register", ...input, root });
    },
    // Whether a folder is live-confined as a real directory inside a configured root.
    admits(root: string): boolean {
      const lexical = normalizeLexical(root, homeDir);
      const entry = list().find((item) => sameRoot(item.root, lexical));
      return isLiveConfined(root, allowed(options.settings()), { requireDir: true, allowEqual: entry?.origin === "route", homeDir });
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
    register(input: { root: string; name: string; origin: ProjectOrigin; id?: string }, nextSettings?: Settings): string | null {
      const settings = nextSettings ?? options.settings();
      const root = confineNew(input.root, allowed(settings), { homeDir });
      if (!root) return null;
      const decision = apply({ kind: "register", ...input, root }, settings);
      return decision.ok ? decision.id : null;
    },
    // A folder added in Wishes: registered if new, listed in Wishes either way.
    addToWishes(name: string, rawRoot: string): "ok" | "invalid_root" | "exists" {
      const settings = options.settings();
      const root = confineNew(rawRoot, allowed(settings), { homeDir, requireDir: true });
      if (!root) return "invalid_root";
      list();
      const current = state(settings);
      const owner = current.members.find((entry) => sameRoot(entry.root, root));
      if (owner && !wishesEligible(owner, lastT3Readable)) return "invalid_root";
      const decision = decide(current, { kind: "register", origin: "manual", root, name, wishes: true });
      if (decision.ok) commit(decision.ops, settings);
      return decision.ok ? "ok" : decision.code === "outside" ? "invalid_root" : "exists";
    },
    // Removes a rolled-back or merged auto-scaffold whose folder was already deleted on disk.
    remove(id: string, nextSettings?: Settings): boolean {
      list();
      const settings = nextSettings ?? options.settings();
      const decision = decide(state(settings, true), { kind: "unroute", id });
      if (decision.ok) commit(decision.ops, settings);
      return decision.ok;
    },
    // Removable in Wishes: lexical match only so a symlink can never delete another project.
    removeRoot(root: string): boolean {
      const lexical = normalizeLexical(root, homeDir);
      const entry = list(true).find((item) => sameRoot(item.root, lexical));
      return entry !== undefined && apply({ kind: "unwish", id: entry.id }).ok;
    },
    checkRoutes(previous: readonly ProjectRoute[], next: readonly ProjectRoute[], nextSettings?: Settings): string | null {
      list();
      return planRoutes(state(nextSettings ?? options.settings()), routeRoots(previous), routeRoots(next)).conflict;
    },
    // Journals planned route ops before writing routes.yaml so a crash before commit replays cleanly on reopen.
    stageRoutes(previous: readonly ProjectRoute[], next: readonly ProjectRoute[], nextSettings: Settings): void {
      list();
      const plan = planRoutes(state(nextSettings), routeRoots(previous), routeRoots(next));
      if (plan.conflict) throw new RegistryConflictError(plan.conflict);
      setKv(db, PENDING_ROUTES_KEY, JSON.stringify({ routesHash: routesHash(nextSettings.routes), ops: plan.ops }), now());
    },
    clearPendingRoutes(): void {
      deletePendingRoutes();
    },
    // A settings save: a changed root moves its route project, a new route registers, a removed one keeps its other memberships.
    applyRoutes(previous: readonly ProjectRoute[], next: readonly ProjectRoute[], nextSettings?: Settings): void {
      const settings = nextSettings ?? options.settings();
      const settleAndMap = () => {
        try {
          sync(settings);
        } catch {
          mapUnmapped(settings);
        }
      };
      const pending = readPendingRoutes();
      if (pending && pending.routesHash === routesHash(settings.routes)) {
        write(() => {
          pending.ops.forEach((op) => execute(op, settings));
          deletePendingRoutes();
        });
        settleAndMap();
        notifyInserted(pending.ops);
        return;
      }
      list();
      const plan = planRoutes(state(settings), routeRoots(previous), routeRoots(next));
      if (plan.conflict) throw new RegistryConflictError(plan.conflict);
      write(() => {
        plan.ops.forEach((op) => execute(op, settings));
        deletePendingRoutes();
      });
      settleAndMap();
      notifyInserted(plan.ops);
    },
    onInserted(listener: (ids: readonly string[]) => void): () => void {
      insertedListeners.add(listener);
      return () => insertedListeners.delete(listener);
    },
    setParent: (id: string, parent: string | null) => apply({ kind: "parent", id, parent }).ok,
    setParentResult: (id: string, parent: string | null) => apply({ kind: "parent", id, parent }),
    regenerateMap: (id: string) => buildMaps([id], options.settings(), { seedLinks: false }),
    effectiveMap(id: string, fresh = false): EffectiveMap | undefined {
      const all = list(fresh);
      const entry = all.find((item) => item.id === id);
      if (!entry) return undefined;
      return computeEffectiveMap(entry, all, allowed(options.settings()), homeDir);
    },
    allowFileWrite(projectId: string, relPath: string): void {
      write(() => {
        db.run("INSERT OR IGNORE INTO file_write_allowances (project_id, rel_path, created_at) VALUES (?, ?, ?)",
          [projectId, relPath, now()]);
      });
    },
    revokeFileWrite(projectId: string, relPath: string): void {
      write(() => {
        db.run("DELETE FROM file_write_allowances WHERE project_id = ? AND rel_path = ?", [projectId, relPath]);
      });
    },
    isFileWriteAllowed(projectId: string, relPath: string): boolean {
      return db.query<{ ok: number }, [string, string]>(
        "SELECT 1 AS ok FROM file_write_allowances WHERE project_id = ? AND rel_path = ? LIMIT 1",
      ).get(projectId, relPath) !== null;
    },
  };

  function routeRoots(routes: readonly ProjectRoute[]): RouteRoot[] {
    return routes.map(({ id, name, root_path }) => ({ id, name: name ?? id, root: canonical(root_path, homeDir) }));
  }

}

export type ProjectRegistry = ReturnType<typeof createProjectRegistry>;
