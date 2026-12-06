import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ProjectRouteSchema, type ProjectRoute } from "@pa/shared";
import { canonicalizePath, expandHome, getConfiguredRoots, hasGitPathSegment, isLexicallyWithinRoot } from "@pa/shared/paths";
import { defaultStateDb, type ProjectRow, readT3Projects, rootKey } from "../threads/binding";
import { type ProjectRegistry, type RegistryEntry } from "./registry";
import { slugify } from "./router";
import { type Settings } from "./settings";

export type CatalogProject = {
  route: ProjectRoute;
  root: string | null;
  source: "config" | "discovered";
};

export function canonical(path: string, homeDir?: string): string | null {
  try {
    return canonicalizePath(path, homeDir);
  } catch {
    return null;
  }
}

export { rootKey };
const isDirectory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// Live T3 projects plus the canonical roots that pass the project filters (inside configured roots, no backups, worktrees or copies).
export function discoverT3Projects(settings: Settings, homeDir?: string): { ok: true; rows: ProjectRow[]; roots: string[] } | { ok: false } {
  const { config } = settings;
  const projects = readT3Projects(defaultStateDb(settings, homeDir));
  if (!projects.ok) return { ok: false };
  const roots = getConfiguredRoots(config).map((path) => {
    const lexical = resolve(expandHome(path, homeDir));
    return { lexical, real: canonical(lexical) ?? lexical };
  });
  const excludes = config.router.discovery.exclude.map((path) => canonical(path, homeDir) ?? expandHome(path, homeDir));
  const candidates = new Set<string>();
  for (const { workspace_root } of projects.rows) {
    if (!isAbsolute(workspace_root) || hasGitPathSegment(workspace_root)) continue;
    const root = canonical(workspace_root, homeDir);
    if (!root || hasGitPathSegment(root) || roots.some(({ real }) => real === root)) continue;
    if (excludes.some((parent) => isLexicallyWithinRoot(root, parent))) continue;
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

// The route a registry entry routes with: its routes.yaml hints at the registry root, else the defaults.
export function routeFor(entry: Pick<RegistryEntry, "id" | "name" | "root">, settings: Settings, homeDir?: string): ProjectRoute | null {
  const route = settings.routes.routes.find(({ id }) => id === entry.id);
  if (!route) return ProjectRouteSchema.safeParse({ id: entry.id, name: entry.name, root_path: entry.root }).data ?? null;
  const yamlRoot = canonical(route.root_path, homeDir);
  return yamlRoot && rootKey(yamlRoot) === rootKey(entry.root) ? route : { ...route, root_path: entry.root };
}

// Routes first in routes.yaml order, then the other registry projects whose folder exists inside a configured root; T3 ones obey discovery.
export function catalogOf(entries: readonly RegistryEntry[], settings: Settings, homeDir?: string): CatalogProject[] {
  const allowed = getConfiguredRoots(settings.config).map((path) => canonical(path, homeDir) ?? expandHome(path, homeDir));
  const { discovery } = settings.config.router;
  const excludes = discovery.exclude.map((path) => canonical(path, homeDir) ?? expandHome(path, homeDir));
  const hidden = (entry: RegistryEntry) => entry.origin === "t3" && (!discovery.t3 || excludes.some((path) => isLexicallyWithinRoot(entry.root, path)));
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const configured = settings.routes.routes.flatMap((yaml): CatalogProject[] => {
    const entry = byId.get(yaml.id);
    const route = entry?.origin === "route" && routeFor(entry, settings, homeDir);
    return entry && route ? [{ route, root: entry.root, source: "config" }] : [];
  });
  const ids = new Set(configured.map(({ route }) => route.id));
  const discovered = entries.filter((entry) => !ids.has(entry.id) && !hidden(entry) && isDirectory(entry.root) &&
    allowed.some((root) => root !== entry.root && isLexicallyWithinRoot(entry.root, root)))
    .flatMap((entry): CatalogProject[] => {
      const route = routeFor(entry, settings, homeDir);
      return route ? [{ route, root: entry.root, source: "discovered" }] : [];
    });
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
