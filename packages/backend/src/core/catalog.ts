import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ProjectRouteSchema, type ProjectRoute } from "@pa/shared";
import { canonicalizePath, expandHome, getConfiguredRoots, hasGitPathSegment, isLexicallyWithinRoot } from "@pa/shared/paths";
import { defaultStateDb, readT3Projects } from "../threads/binding";
import { slugify } from "./router";
import { type Settings } from "./settings";

export type CatalogProject = {
  route: ProjectRoute;
  root: string | null;
  source: "config" | "discovered";
};

const CACHE_MS = 60_000;

function canonical(path: string, homeDir?: string): string | null {
  try {
    return canonicalizePath(path, homeDir);
  } catch {
    return null;
  }
}

function routeCatalog(settings: Settings, homeDir?: string): CatalogProject[] {
  const explicit = settings.routes.routes.map((route): CatalogProject => ({
    route, source: "config", root: canonical(route.root_path, homeDir),
  }));
  const { config } = settings;
  if (!config.router.discovery.t3) return explicit;
  const projects = readT3Projects(defaultStateDb(settings, homeDir));
  if (!projects.ok) return explicit;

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

  const ids = new Set(explicit.map(({ route }) => route.id));
  const explicitRoots = new Set(explicit.map(({ root }) => root));
  const paths = [...candidates].sort();
  const discovered = paths.filter((root) => !explicitRoots.has(root));

  const baseIds = new Set(discovered.map((root) => slugify(basename(root), "project")));
  const names = [...explicit.map(({ route }) => route.name ?? route.id), ...discovered.map((root) => basename(root))]
    .map((name) => name.toLowerCase());
  for (const root of discovered) {
    const shared = names.filter((name) => name === basename(root).toLowerCase()).length > 1;
    const name = shared ? `${basename(dirname(root))}/${basename(root)}` : basename(root);
    const base = slugify(basename(root), "project");
    let id = base;
    if (ids.has(id)) {
      const hashed = `${base}-${Bun.CryptoHasher.hash("sha256", root, "hex").slice(0, 6)}`;
      id = hashed;
      for (let n = 2; ids.has(id) || baseIds.has(id); n++) id = `${hashed}-${n}`;
    }
    const parsed = ProjectRouteSchema.safeParse({ id, name, root_path: root });
    if (!parsed.success) continue;
    explicit.push({ route: parsed.data, root, source: "discovered" });
    ids.add(id);
  }
  return explicit;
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

export function createProjectCatalog(settings: () => Settings, homeDir?: string, now = Date.now) {
  let cached: { settings: Settings; until: number; projects: readonly CatalogProject[] } | undefined;
  return (fresh = false): readonly CatalogProject[] => {
    const current = settings();
    const time = now();
    if (!fresh && cached?.settings === current && cached.until > time) return cached.projects;
    const projects = routeCatalog(current, homeDir);
    cached = { settings: current, until: time + CACHE_MS, projects };
    return projects;
  };
}

export function projectSummaries(projects: readonly CatalogProject[], ids: readonly string[]) {
  const names = new Map(projects.map(({ route }) => [route.id, route.name ?? route.id]));
  return [...new Set(ids)].flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [{ id, name }];
  });
}
