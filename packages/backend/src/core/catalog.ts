import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ProjectRouteSchema, type ProjectRoute, validateRelativeSubpath } from "@pa/shared";
import {
  canonicalAllowedRoots,
  expandHome,
  getConfiguredRoots,
  hasGitPathSegment,
  isLexicallyWithinRoot,
  isLiveConfined,
  normalizeLexical,
  tryCanonicalizePath,
} from "@pa/shared/paths";
import { defaultStateDb, type ProjectRow, readT3Projects, rootKey } from "../threads/binding";
import { computeEffectiveMap, type EffectiveMap } from "./fileMap";
import { type ProjectRegistry, type RegistryEntry } from "./registry";
import { slugify } from "./router";
import { type Settings } from "./settings";

export type CatalogProject = {
  route: ProjectRoute;
  root: string | null;
  source: "config" | "discovered";
  mapRevision?: string;
  effectiveMap?: EffectiveMap;
};

export const canonical = tryCanonicalizePath;
export { rootKey };

const prefix = (root: string) => rootKey(root.endsWith("/") ? root : `${root}/`);
export const sameRoot = (a: string, b: string) => rootKey(a) === rootKey(b);
export const below = (path: string, root: string) => rootKey(path).startsWith(prefix(root)) && rootKey(path) !== rootKey(root);
const excludedBy = (path: string, excludes: readonly string[]) => excludes.some((parent) => sameRoot(path, parent) || below(path, parent));

// Live T3 projects plus the canonical roots that pass the project filters (inside configured roots, no backups, worktrees or copies).
export function discoverT3Projects(settings: Settings, homeDir?: string): { ok: true; rows: ProjectRow[]; roots: string[] } | { ok: false } {
  const { config } = settings;
  const projects = readT3Projects(defaultStateDb(settings, homeDir));
  if (!projects.ok) return { ok: false };
  const roots = getConfiguredRoots(config).flatMap((path) => {
    if (hasGitPathSegment(path)) return [];
    const lexical = resolve(expandHome(path, homeDir));
    const real = canonical(lexical);
    return real && !hasGitPathSegment(real) ? [{ lexical, real }] : [];
  });
  const excludes = config.router.discovery.exclude.map((path) => canonical(path, homeDir) ?? normalizeLexical(path, homeDir));
  const candidates = new Set<string>();
  for (const { workspace_root } of projects.rows) {
    if (!isAbsolute(workspace_root) || hasGitPathSegment(workspace_root)) continue;
    const root = canonical(workspace_root, homeDir);
    if (!root || hasGitPathSegment(root) || roots.some(({ real }) => sameRoot(real, root))) continue;
    if (excludedBy(root, excludes)) continue;
    const name = basename(root).toLowerCase();
    if (name.startsWith(".") || name.endsWith("-wt") || name.includes("backup")) continue;
    try {
      if (!roots.some(({ lexical, real }) => plainDirectoryBelow(workspace_root, lexical, real, root) ||
        plainDirectoryBelow(workspace_root, real, real, root))) continue;
      if (lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile()) continue;
    } catch {
      continue;
    }
    candidates.add(root);
  }
  return { ok: true, rows: projects.rows, roots: [...candidates].sort() };
}

// Today's slug rules: the folder name, a hash suffix on collisions, and the parent folder in the name when names repeat.
export function assignIds(taken: Iterable<string>, names: Iterable<string>, roots: readonly string[]) {
  const ids = new Set(taken);
  const baseIds = new Set(roots.map((root) => slugify(basename(root), "project")));
  const all = [...names, ...roots.map((root) => basename(root))].map((name) => name.toLowerCase());
  return roots.flatMap((root) => {
    const shared = all.filter((name) => name === basename(root).toLowerCase()).length > 1;
    const name = shared ? `${basename(dirname(root))}/${basename(root)}` : basename(root);
    const base = slugify(basename(root), "project");
    let id = base;
    if (ids.has(id)) {
      const hashed = `${base}-${Bun.CryptoHasher.hash("sha256", root, "hex").slice(0, 6)}`;
      id = hashed;
      for (let n = 2; ids.has(id) || baseIds.has(id); n++) id = `${hashed}-${n}`;
    }
    if (!ProjectRouteSchema.safeParse({ id, name, root_path: root }).success) return [];
    ids.add(id);
    return [{ id, name, root }];
  });
}

function plainDirectoryBelow(path: string, parent: string, realParent: string, root: string): boolean {
  if (!isLexicallyWithinRoot(path, parent)) return false;
  const suffix = relative(parent, path);
  if (!suffix || join(realParent, suffix) !== root) return false;
  let cursor = parent;
  return suffix.split("/").every((segment) => {
    cursor = join(cursor, segment);
    return lstatSync(cursor, { throwIfNoEntry: false })?.isDirectory() === true;
  });
}

// The route a registry entry routes with: routes.yaml hints only for route-origin entries, else the defaults.
export function routeFor(entry: Pick<RegistryEntry, "id" | "name" | "root" | "origin">, settings: Settings, homeDir?: string): ProjectRoute | null {
  const route = entry.origin === "route" ? settings.routes.routes.find(({ id }) => id === entry.id) : undefined;
  if (!route) return ProjectRouteSchema.safeParse({ id: entry.id, name: entry.name, root_path: entry.root }).data ?? null;
  const yamlRoot = canonical(route.root_path, homeDir);
  return yamlRoot === entry.root ? route : { ...route, root_path: entry.root };
}

// Derives the executor's ProjectRoute paths from the effective file map while keeping routing hints from routes.yaml.
function routeWithMap(route: ProjectRoute, map: EffectiveMap): ProjectRoute {
  const safePath = (candidate: string, fallback: string) =>
    validateRelativeSubpath(candidate) === null ? candidate : fallback;
  return {
    ...route,
    notes_dir: safePath(map.meetings.path, route.notes_dir),
    raw_transcripts_dir: safePath(map.raw_transcripts.path, route.raw_transcripts_dir),
    todos_path: safePath(map.todo_target.path, route.todos_path),
    timeline_path: safePath(map.timeline.path, route.timeline_path),
  };
}

// Routes first in routes.yaml order, then the other registry projects whose folder is live-confined inside a configured root; T3 ones obey discovery.
export function catalogOf(entries: readonly RegistryEntry[], settings: Settings, homeDir?: string): CatalogProject[] {
  const allowed = canonicalAllowedRoots(settings.config, homeDir);
  const { discovery } = settings.config.router;
  const excludes = discovery.exclude.map((path) => canonical(path, homeDir) ?? normalizeLexical(path, homeDir));
  const hidden = (entry: RegistryEntry) => entry.origin === "t3" && (!discovery.t3 || excludedBy(entry.root, excludes));
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const build = (entry: RegistryEntry, source: "config" | "discovered"): CatalogProject[] => {
    const base = routeFor(entry, settings, homeDir);
    if (!base) return [];
    const effectiveMap = computeEffectiveMap(entry, entries, allowed, homeDir);
    return [{ route: routeWithMap(base, effectiveMap), root: entry.root, source, mapRevision: effectiveMap.revision, effectiveMap }];
  };
  const configured = settings.routes.routes.flatMap((yaml): CatalogProject[] => {
    const entry = byId.get(yaml.id);
    if (!entry || entry.origin !== "route" || !isLiveConfined(entry.root, allowed, { requireDir: false, allowEqual: true, homeDir })) return [];
    return build(entry, "config");
  });
  const ids = new Set(configured.map(({ route }) => route.id));
  const discovered = entries.filter((entry) => !ids.has(entry.id) && !hidden(entry) &&
    isLiveConfined(entry.root, allowed, { requireDir: true, allowEqual: false, homeDir }))
    .flatMap((entry): CatalogProject[] => build(entry, "discovered"));
  return [...configured, ...discovered];
}

export function createProjectCatalog(registry: ProjectRegistry) {
  return (fresh = false): readonly CatalogProject[] => registry.catalog(fresh);
}

export function projectSummaries(resolve: (id: string) => CatalogProject | undefined, ids: readonly string[]) {
  return [...new Set(ids)].flatMap((id) => {
    const route = resolve(id)?.route;
    return route ? [{ id, name: route.name ?? route.id }] : [];
  });
}
