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

export function normalizeLexical(inputPath: string, homeDir = os.homedir()): string {
  const expanded = expandHome(inputPath, homeDir);
  if (expanded.startsWith("/")) {
    const normalized = path.posix.normalize(expanded);
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  }
  return path.resolve(expanded);
}

// Checks exact-case containment on already-canonical paths without consulting the filesystem.
export function isExactWithin(candidatePath: string, rootPath: string): boolean {
  if (candidatePath === rootPath) return true;
  const prefix = rootPath === path.sep ? path.sep : `${rootPath}${path.sep}`;
  return candidatePath.startsWith(prefix);
}

// Returns true when path exists as a non-symlink file or directory.
export function isPlainPath(targetPath: string, kind: "file" | "dir"): boolean {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  return kind === "file" ? stat?.isFile() === true : stat?.isDirectory() === true;
}

// Canonicalizes a path safely, returning null on invalid or dangling paths.
export function tryCanonicalizePath(inputPath: string, homeDir = os.homedir()): string | null {
  try {
    return canonicalizePath(inputPath, homeDir);
  } catch {
    return null;
  }
}

// Canonical configured roots, dropping any root that cannot be canonicalized or contains '.git'.
export function canonicalAllowedRoots(config: Pick<AppConfig, "roots">, homeDir = os.homedir()): string[] {
  return getConfiguredRoots(config).flatMap((root) => {
    if (hasGitPathSegment(root)) return [];
    const real = tryCanonicalizePath(root, homeDir);
    return real && !hasGitPathSegment(real) ? [real] : [];
  });
}

// Confines a newly supplied path against canonical allowed roots using exact-case containment.
export function confineNew(
  rawPath: string,
  allowed: readonly string[],
  options: { homeDir?: string; requireDir?: boolean } = {},
): string | null {
  if (!rawPath || hasGitPathSegment(rawPath)) return null;
  const real = tryCanonicalizePath(rawPath, options.homeDir);
  if (!real || hasGitPathSegment(real)) return null;
  if (!allowed.some((parent) => isExactWithin(real, parent))) return null;
  if (options.requireDir && !isPlainPath(real, "dir")) return null;
  return real;
}

// Checks a stored canonical path is still live-canonical, '.git'-free, and confined within allowed roots.
export function isLiveConfined(
  storedPath: string,
  allowed: readonly string[],
  options: { requireDir: boolean; allowEqual: boolean; homeDir?: string },
): boolean {
  if (!storedPath || hasGitPathSegment(storedPath)) return false;
  const real = tryCanonicalizePath(storedPath, options.homeDir);
  if (real !== storedPath || hasGitPathSegment(real)) return false;
  const within = allowed.some((parent) =>
    options.allowEqual ? isExactWithin(real, parent) : real !== parent && isExactWithin(real, parent),
  );
  if (!within) return false;
  if (options.requireDir && !isPlainPath(real, "dir")) return false;
  return true;
}

// Resolves config/state dirs per PA_CONFIG_DIR/PA_STATE_DIR -> XDG -> home defaults, plus the pa.sock path.
export function resolveRuntimeDirs(env: Record<string, string | undefined> = process.env, homeDir = os.homedir()) {
  const configDir = expandHome(env.PA_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "personal-assistant"), homeDir);
  const stateDir = expandHome(env.PA_STATE_DIR || path.join(env.XDG_STATE_HOME || path.join(homeDir, ".local", "state"), "personal-assistant"), homeDir);
  return { configDir, stateDir, homeDir, socketPath: path.join(stateDir, "pa.sock") };
}

export type RuntimeDirs = ReturnType<typeof resolveRuntimeDirs>;

export class SandboxViolationError extends Error {}

let sandboxMemo: { key: string; roots: string[] } | undefined;

// A sandboxed backend (PA_SANDBOX_ROOT set) may only touch its sandbox, state and config dirs; null means unrestricted.
export function sandboxRoots(env: Record<string, string | undefined> = process.env): string[] | null {
  const root = env.PA_SANDBOX_ROOT;
  if (root === undefined) return null;
  const { configDir, stateDir } = resolveRuntimeDirs(env);
  const key = `${root}\0${configDir}\0${stateDir}`;
  if (sandboxMemo?.key !== key) {
    const dirs = path.isAbsolute(root) ? [root, configDir, stateDir] : [];
    sandboxMemo = { key, roots: dirs.flatMap((dir) => tryCanonicalizePath(dir) ?? []) };
  }
  return sandboxMemo.roots;
}

// Throws unless the path is inside the sandbox; a no-op without PA_SANDBOX_ROOT.
export function assertSandboxed(targetPath: string, env: Record<string, string | undefined> = process.env): void {
  const roots = sandboxRoots(env);
  if (roots === null) return;
  const real = tryCanonicalizePath(targetPath);
  if (!real || !roots.some((root) => isExactWithin(real, root))) {
    throw new SandboxViolationError(`Path '${targetPath}' is outside the sandbox`);
  }
}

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

let canonicalMemo: Map<string, string> | null = null;

// Runs a synchronous read with canonicalizePath answers shared inside it, so one request resolves each path once.
export function withCanonicalMemo<T>(read: () => T): T {
  if (canonicalMemo) return read();
  canonicalMemo = new Map();
  try {
    return read();
  } finally {
    canonicalMemo = null;
  }
}

export function canonicalizePath(inputPath: string, homeDir = os.homedir()): string {
  if (!canonicalMemo) return canonicalizeNow(inputPath, homeDir);
  const key = `${homeDir}\0${inputPath}`;
  const known = canonicalMemo.get(key);
  if (known !== undefined) return known;
  const canonical = canonicalizeNow(inputPath, homeDir);
  canonicalMemo.set(key, canonical);
  return canonical;
}

// Canonicalizes the nearest existing ancestor via lstatSync, failing closed on dangling symlinks.
function canonicalizeNow(inputPath: string, homeDir: string): string {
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
      return isExactWithin(canonicalRoute, canonicalizePath(root, homeDir));
    } catch {
      return false;
    }
  });
  if (!routeWithinConfigured) {
    throw new Error(`Route root '${routeRoot}' is outside configured roots`);
  }
  if (!isExactWithin(canonicalCandidate, canonicalRoute)) {
    throw new Error(`Path '${candidatePath}' escapes route root '${routeRoot}'`);
  }
  assertSandboxed(canonicalCandidate);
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
