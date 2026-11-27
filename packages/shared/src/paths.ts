import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig, RoutesFile } from "./schemas";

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

// Resolves a target path cleanly, canonicalizing the nearest existing ancestor to preserve exact APFS casing.
export function canonicalizePath(inputPath: string, homeDir = os.homedir()): string {
  const expanded = expandHome(inputPath, homeDir);
  const resolved = path.resolve(expanded);
  const trailing: string[] = [];
  let cursor = resolved;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.realpathSync.native(cursor);
  return trailing.length === 0 ? realBase : path.join(realBase, ...trailing);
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

    if (!isWithinAnyRoot(route.root_path, allowedRoots, homeDir)) {
      throw new Error(
        `Route '${route.id}' root_path '${route.root_path}' is outside configured roots`,
      );
    }
  }
}
