import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AppConfig,
  type RoutesFile,
  validateConfig,
  validateRoutes,
} from "./schemas";

// Expands a leading '~' or '~/' to the current user's home directory.
export function expandHome(inputPath: string, homeDir = os.homedir()): string {
  if (inputPath === "~") {
    return homeDir;
  }
  if (inputPath.startsWith("~/")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

// Returns true when any path component equals '.git' case-insensitively.
export function hasGitPathSegment(inputPath: string): boolean {
  return inputPath
    .split(/[\\/]/)
    .some((segment) => segment.toLowerCase() === ".git");
}

// Canonicalizes the nearest existing ancestor via lstatSync, failing closed on dangling symlinks.
export function canonicalizePath(inputPath: string, homeDir = os.homedir()): string {
  const expanded = expandHome(inputPath, homeDir);
  const resolved = path.resolve(expanded);
  const trailing: string[] = [];
  let cursor = resolved;

  while (true) {
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat !== undefined) {
      let realBase: string;
      try {
        realBase = fs.realpathSync.native(cursor);
      } catch (err) {
        if (stat.isSymbolicLink()) {
          throw new Error(`Dangling symlink encountered at '${cursor}'`);
        }
        throw err;
      }
      return trailing.length === 0 ? realBase : path.join(realBase, ...trailing);
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }
}

// Checks whether a path resides at or within a single canonicalized root without case folding.
export function isWithinRoot(candidatePath: string, rootPath: string, homeDir = os.homedir()): boolean {
  const canonicalCandidate = canonicalizePath(candidatePath, homeDir);
  const canonicalRoot = canonicalizePath(rootPath, homeDir);
  if (canonicalCandidate === canonicalRoot) {
    return true;
  }
  const prefix = canonicalRoot === path.sep ? path.sep : `${canonicalRoot}${path.sep}`;
  return canonicalCandidate.startsWith(prefix);
}

export function getConfiguredRoots(config: Pick<AppConfig, "roots">): string[] {
  return [config.roots.privat, config.roots.projects, ...config.roots.extra];
}

export function isWithinAnyRoot(
  candidatePath: string,
  roots: readonly string[],
  homeDir = os.homedir(),
): boolean {
  return roots.some((root) => isWithinRoot(candidatePath, root, homeDir));
}

// Validates cross-file invariants connecting routes to active app configuration.
export function validateRoutesAgainstConfig(
  routesFile: RoutesFile,
  config: Pick<AppConfig, "roots" | "voice">,
  homeDir = os.homedir(),
): void {
  const prefixes = new Set(config.voice.computer_use_prefixes.map((p) => p.trim().toLowerCase()));
  const allowedRoots = getConfiguredRoots(config);

  for (const route of routesFile.routes) {
    const candidates = [route.id, ...(route.name ? [route.name] : []), ...route.tags];
    for (const alias of candidates) {
      const normalized = alias.trim().toLowerCase();
      if (prefixes.has(normalized)) {
        throw new Error(
          `Route '${route.id}' alias '${alias}' collides with configured voice.computer_use_prefixes`,
        );
      }
    }

    if (hasGitPathSegment(route.root_path)) {
      throw new Error(`Route '${route.id}' root_path must not target '.git'`);
    }

    const canonicalRoute = canonicalizePath(route.root_path, homeDir);
    if (hasGitPathSegment(canonicalRoute)) {
      throw new Error(`Route '${route.id}' resolves inside a '.git' directory`);
    }

    if (!isWithinAnyRoot(canonicalRoute, allowedRoots, homeDir)) {
      throw new Error(
        `Route '${route.id}' root_path '${route.root_path}' is outside configured roots`,
      );
    }
  }
}

// Single settings choke point enforcing schema and cross-file config + routes invariants together.
export function loadValidated(
  rawConfig: unknown,
  rawRoutes: unknown,
  homeDir = os.homedir(),
): { config: AppConfig; routes: RoutesFile } {
  const config = validateConfig(rawConfig);
  const routes = validateRoutes(rawRoutes);
  validateRoutesAgainstConfig(routes, config, homeDir);
  return { config, routes };
}
