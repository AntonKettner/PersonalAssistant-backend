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

function normalizeLexical(inputPath: string, homeDir: string): string {
  const expanded = expandHome(inputPath, homeDir);
  if (expanded.startsWith("/")) {
    const normalized = path.posix.normalize(expanded);
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  }
  return path.resolve(expanded);
}

// Resolves config/state dirs per PA_CONFIG_DIR/PA_STATE_DIR -> XDG -> home defaults, plus the pa.sock path.
export function resolveRuntimeDirs(env: Record<string, string | undefined> = process.env, homeDir = os.homedir()) {
  const configDir = expandHome(env.PA_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "personal-assistant"), homeDir);
  const stateDir = expandHome(env.PA_STATE_DIR || path.join(env.XDG_STATE_HOME || path.join(homeDir, ".local", "state"), "personal-assistant"), homeDir);
  return { configDir, stateDir, homeDir, socketPath: path.join(stateDir, "pa.sock") };
}

export type RuntimeDirs = ReturnType<typeof resolveRuntimeDirs>;

// Pure lexical containment check without consulting the filesystem.
export function isLexicallyWithinRoot(
  candidatePath: string,
  rootPath: string,
  homeDir = os.homedir(),
): boolean {
  const c = normalizeLexical(candidatePath, homeDir);
  const r = normalizeLexical(rootPath, homeDir);
  if (c === r) {
    return true;
  }
  const prefix = r === "/" ? "/" : `${r}/`;
  return c.startsWith(prefix);
}

// Canonicalizes the nearest existing ancestor via lstatSync, failing closed on dangling symlinks.
export function canonicalizePath(inputPath: string, homeDir = os.homedir()): string {
  if (inputPath.split(/[\\/]/).some((segment) => segment === "..")) {
    throw new Error(`Path must not contain '..' segments: ${inputPath}`);
  }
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

// Enforces full write/read-time confinement: target -> canonical routeRoot -> canonical allowedRoot.
export function assertConfinedPath(
  candidatePath: string,
  routeRoot: string,
  allowedRoots: readonly string[],
  homeDir = os.homedir(),
): string {
  if (hasGitPathSegment(candidatePath) || hasGitPathSegment(routeRoot)) {
    throw new Error(`Path targets restricted '.git' directory: ${candidatePath}`);
  }
  const canonicalCandidate = canonicalizePath(candidatePath, homeDir);
  const canonicalRoute = canonicalizePath(routeRoot, homeDir);
  if (hasGitPathSegment(canonicalCandidate) || hasGitPathSegment(canonicalRoute)) {
    throw new Error(`Canonical path resolves inside '.git' directory: ${canonicalCandidate}`);
  }

  const routeWithinConfigured = allowedRoots.some((root) => {
    if (hasGitPathSegment(root)) {
      return false;
    }
    try {
      return isWithinRoot(canonicalRoute, canonicalizePath(root, homeDir), homeDir);
    } catch {
      return false;
    }
  });
  if (!routeWithinConfigured) {
    throw new Error(`Route root '${routeRoot}' is outside configured roots`);
  }
  if (!isWithinRoot(canonicalCandidate, canonicalRoute, homeDir)) {
    throw new Error(`Path '${candidatePath}' escapes route root '${routeRoot}'`);
  }
  return canonicalCandidate;
}

// Pure validation of cross-file config + routes invariants without live filesystem I/O.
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

    if (!allowedRoots.some((root) => isLexicallyWithinRoot(route.root_path, root, homeDir))) {
      throw new Error(
        `Route '${route.id}' root_path '${route.root_path}' is outside configured roots`,
      );
    }
  }
}

// Single settings choke point enforcing schema and cross-file invariants purely in memory.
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
