import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { SlugIdSchema, validateRelativeSubpath } from "@pa/shared";
import { canonicalizePath, isPlainPath } from "@pa/shared/paths";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { below, sameRoot } from "./catalog";
import { type FileMapEntry, type FileMapKind, type RegistryEntry } from "./registry";
import {
  atomicTempName,
  atomicWrite,
  assertGitIgnored,
  ensureDirGitIgnored,
  isGitTracked,
  PathSafetyError,
  readRegularFile,
  readText,
  resolveSafePath,
  WriteConflictError,
} from "./safety";

export const PA_DIR = ".personal-assistant";
export const PA_CONFIG_FILE = `${PA_DIR}/config.yaml`;

export const PA_DEFAULTS = {
  meetings: `${PA_DIR}/meetings`,
  raw_transcripts: `${PA_DIR}/meetings/raw`,
  todo_target: `${PA_DIR}/todos.md`,
  timeline: `${PA_DIR}/timeline.md`,
  wishes: `${PA_DIR}/wishes.md`,
  inbox: `${PA_DIR}/inbox`,
} as const;

const INVALID_TYPE_PATH = "\x00invalid-type";
const mapPath = z.preprocess((value) => (typeof value === "string" ? value : value === null ? "" : INVALID_TYPE_PATH), z.string());

export const ProjectMapOverridesSchema = z.object({
  wishes: mapPath.optional(),
  todos: z.preprocess((value) => (Array.isArray(value) ? value : [INVALID_TYPE_PATH]), z.array(mapPath)).optional(),
  todo_target: mapPath.optional(),
  timeline: mapPath.optional(),
  meetings: mapPath.optional(),
  raw_transcripts: mapPath.optional(),
  inbox: mapPath.optional(),
}).strict();

export const ProjectConfigSchema = z.object({
  id: SlugIdSchema.optional(),
  map: z.preprocess((value) => (value === null ? undefined : value), ProjectMapOverridesSchema).optional(),
}).strict();

export type ProjectMapOverrides = z.infer<typeof ProjectMapOverridesSchema>;
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export type ValidatedMapEntry = {
  kind: FileMapKind;
  path: string;
  absPath: string | null;
  valid: boolean;
  readOnly: boolean;
  reason: string | null;
};

export type EffectiveMap = {
  projectId: string;
  root: string;
  revision: string;
  meetings: ValidatedMapEntry;
  raw_transcripts: ValidatedMapEntry;
  todo_target: ValidatedMapEntry;
  timeline: ValidatedMapEntry;
  wishes: ValidatedMapEntry;
  inbox: ValidatedMapEntry;
  todos: ValidatedMapEntry[];
  invalid: { kind: FileMapKind; path: string; reason: string }[];
  configError: string | null;
};

export type ListWriteDecision =
  | { writable: true; readable: true; policy: "pa_folder" | "referenced"; absPath: string; relPath: string }
  | { writable: false; readable: boolean; reason: string; absPath: string | null; relPath: string };

export const isInsidePaDir = (relPath: string) => {
  const lower = relPath.toLowerCase();
  return lower === PA_DIR || lower.startsWith(`${PA_DIR}/`);
};

const hasNodeModulesSegment = (relPath: string) =>
  relPath.split("/").some((segment) => segment.toLowerCase() === "node_modules");

const isMarkdownKind = (kind: FileMapKind) =>
  kind === "wishes" || kind === "todos" || kind === "todo_target" || kind === "timeline";

const isDirKind = (kind: FileMapKind) => kind === "meetings" || kind === "raw_transcripts";

// Checks every segment along relPath inside projectRoot without throwing ENOTDIR or EACCES.
export function inspectPathSegments(projectRoot: string, relPath: string): "ok" | "symlink" | "not_dir" | "unreadable" {
  const segments = relPath.split("/");
  let cursor = projectRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let stat;
    try {
      stat = lstatSync(cursor, { throwIfNoEntry: false });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return code === "ENOTDIR" ? "not_dir" : "unreadable";
    }
    if (!stat) return "ok";
    if (stat.isSymbolicLink()) return "symlink";
    if (i < segments.length - 1 && !stat.isDirectory()) return "not_dir";
  }
  return "ok";
}

// Reads <project>/.personal-assistant/config.yaml without following symlinks; never throws.
export function readProjectConfig(
  projectRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
): { config: ProjectConfig | null; error: string | null } {
  const seg = inspectPathSegments(projectRoot, PA_CONFIG_FILE);
  if (seg === "symlink") return { config: null, error: "Project config.yaml is a symlink" };
  if (seg === "not_dir") return { config: null, error: ".personal-assistant is not a directory" };
  if (seg === "unreadable") return { config: null, error: "Project config.yaml is unreadable" };
  const candidate = join(projectRoot, PA_CONFIG_FILE);
  let safe: string;
  try {
    safe = resolveSafePath(candidate, projectRoot, allowedRoots, homeDir);
    const canonicalRoot = canonicalizePath(projectRoot, homeDir);
    if (safe !== join(canonicalRoot, PA_CONFIG_FILE)) {
      return { config: null, error: "Project config.yaml path is redirected" };
    }
  } catch {
    return { config: null, error: "Project config.yaml is outside allowed roots" };
  }
  let raw: string | undefined;
  try {
    raw = readText(safe);
  } catch {
    return { config: null, error: "Project config.yaml is unreadable" };
  }
  if (raw === undefined) return { config: null, error: null };
  try {
    const parsed = parse(raw);
    if (parsed === null || parsed === undefined) return { config: {}, error: null };
    const result = ProjectConfigSchema.safeParse(parsed);
    if (!result.success) return { config: null, error: "Project config.yaml has invalid format" };
    return { config: result.data, error: null };
  } catch {
    return { config: null, error: "Project config.yaml is invalid YAML" };
  }
}

// Validates a single map entry on use: subpath, type, confinement, no symlinks, no .git/node_modules, child ownership.
export function validateMapEntry(
  kind: FileMapKind,
  relPath: string,
  projectRoot: string,
  allowedRoots: readonly string[],
  childProjects: readonly { id: string; root: string }[],
  homeDir?: string,
): ValidatedMapEntry {
  const fail = (reason: string, displayPath = relPath): ValidatedMapEntry => ({
    kind, path: displayPath, absPath: null, valid: false, readOnly: true, reason,
  });
  if (relPath === INVALID_TYPE_PATH) return fail("Invalid path: expected a string", "");
  const syntaxErr = validateRelativeSubpath(relPath);
  if (syntaxErr) return fail(`Invalid path: ${syntaxErr}`);
  if (hasNodeModulesSegment(relPath)) return fail("Path must not target node_modules");
  if (isInsidePaDir(relPath) && relPath.split("/")[0] !== PA_DIR) {
    return fail(".personal-assistant folder name must be lowercase");
  }
  if (isMarkdownKind(kind) && !relPath.toLowerCase().endsWith(".md")) {
    return fail("List file must have a .md extension");
  }
  const seg = inspectPathSegments(projectRoot, relPath);
  if (seg === "symlink") return fail("Path is a symlink");
  if (seg === "not_dir") return fail("Parent path is not a directory");
  if (seg === "unreadable") return fail("Path is unreadable");

  let safe: string;
  try {
    const canonicalRoot = canonicalizePath(projectRoot, homeDir);
    const candidate = join(canonicalRoot, relPath);
    safe = resolveSafePath(candidate, canonicalRoot, allowedRoots, homeDir);
    if (safe !== candidate) return fail("Path is redirected outside project root");
  } catch {
    return fail("Path is outside allowed roots");
  }

  let stat;
  try {
    stat = lstatSync(safe, { throwIfNoEntry: false });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return fail(code === "ENOTDIR" ? "Parent path is not a directory" : "Path is unreadable");
  }
  if (stat) {
    if (stat.isSymbolicLink()) return fail("Path is a symlink");
    if (isMarkdownKind(kind) && !stat.isFile()) return fail("Expected a regular .md file");
    if (isDirKind(kind) && !stat.isDirectory()) return fail("Expected a directory");
    if (kind === "inbox" && !stat.isFile() && !stat.isDirectory()) return fail("Expected a regular file or directory");
  }

  const childOwner = childProjects.find((child) => sameRoot(safe, child.root) || below(safe, child.root));
  if (childOwner) {
    if (isDirKind(kind)) return fail(`Path belongs to child project "${childOwner.id}"`);
    return {
      kind, path: relPath, absPath: safe, valid: true, readOnly: true,
      reason: `Owned by child project "${childOwner.id}"`,
    };
  }
  return { kind, path: relPath, absPath: safe, valid: true, readOnly: false, reason: null };
}

// Computes the effective file map (generated + config.yaml overrides + .personal-assistant/ defaults) and its revision hash.
export function computeEffectiveMap(
  entry: Pick<RegistryEntry, "id" | "root" | "fileMap">,
  allEntries: readonly Pick<RegistryEntry, "id" | "root">[],
  allowedRoots: readonly string[],
  homeDir?: string,
): EffectiveMap {
  const { config, error: configError } = readProjectConfig(entry.root, allowedRoots, homeDir);
  const overrides = config?.map;
  const firstOf = (kind: FileMapKind) => entry.fileMap.find((item) => item.kind === kind)?.path;
  const generatedTodos = entry.fileMap.filter((item) => item.kind === "todos").map((item) => item.path);

  const meetingsPath = overrides?.meetings ?? firstOf("meetings") ?? PA_DEFAULTS.meetings;
  const derivedRaw = meetingsPath === "" || meetingsPath === INVALID_TYPE_PATH ? meetingsPath : `${meetingsPath}/raw`;
  const rawPath = overrides?.raw_transcripts ?? (overrides?.meetings !== undefined ? derivedRaw : firstOf("raw_transcripts")) ?? derivedRaw;
  const generatedReadme = generatedTodos
    .filter((path) => path === "README.md" || path.endsWith("/README.md"))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
  const todoTargetPath = overrides?.todo_target ?? firstOf("todo_target") ?? generatedReadme ?? PA_DEFAULTS.todo_target;
  const timelinePath = overrides?.timeline ?? firstOf("timeline") ?? PA_DEFAULTS.timeline;
  const wishesPath = overrides?.wishes ?? firstOf("wishes") ?? PA_DEFAULTS.wishes;
  const inboxPath = overrides?.inbox ?? firstOf("inbox") ?? PA_DEFAULTS.inbox;

  const todoPaths = [...new Set([...(overrides?.todos ?? generatedTodos), todoTargetPath])];
  const childProjects = allEntries.filter((other) => other.id !== entry.id && below(other.root, entry.root));
  const check = (kind: FileMapKind, path: string) =>
    validateMapEntry(kind, path, entry.root, allowedRoots, childProjects, homeDir);

  const meetings = check("meetings", meetingsPath);
  const raw_transcripts = check("raw_transcripts", rawPath);
  const todo_target = check("todo_target", todoTargetPath);
  const timeline = check("timeline", timelinePath);
  const wishes = check("wishes", wishesPath);
  const inbox = check("inbox", inboxPath);
  const todos = todoPaths.map((path) => check("todos", path));

  const invalid: { kind: FileMapKind; path: string; reason: string }[] = [];
  for (const item of [meetings, raw_transcripts, todo_target, timeline, wishes, inbox, ...todos]) {
    if (!item.valid && item.reason) invalid.push({ kind: item.kind, path: item.path, reason: item.reason });
  }

  const snap = (item: ValidatedMapEntry) => ({ path: item.path, valid: item.valid, readOnly: item.readOnly, reason: item.reason });
  const fingerprint = {
    id: entry.id,
    root: entry.root,
    meetings: snap(meetings),
    raw_transcripts: snap(raw_transcripts),
    todo_target: snap(todo_target),
    timeline: snap(timeline),
    wishes: snap(wishes),
    inbox: snap(inbox),
    todos: todos.map(snap),
    configError,
  };
  const revision = Bun.CryptoHasher.hash("sha256", JSON.stringify(fingerprint), "hex");

  return {
    projectId: entry.id,
    root: entry.root,
    revision,
    meetings,
    raw_transcripts,
    todo_target,
    timeline,
    wishes,
    inbox,
    todos,
    invalid,
    configError,
  };
}

// Single decision function for list-file writability: .personal-assistant/ vs untracked/allowed referenced files.
export function classifyListWrite(
  entry: ValidatedMapEntry,
  isAllowed: (relPath: string) => boolean,
): ListWriteDecision {
  if (!entry.valid || !entry.absPath) {
    return { writable: false, readable: false, reason: entry.reason ?? "invalid map entry", absPath: null, relPath: entry.path };
  }
  if (entry.readOnly) {
    return { writable: false, readable: true, reason: entry.reason ?? "read-only", absPath: entry.absPath, relPath: entry.path };
  }
  if (isInsidePaDir(entry.path)) {
    if (isGitTracked(entry.absPath)) {
      return { writable: false, readable: true, reason: "tracked in Git (read-only)", absPath: entry.absPath, relPath: entry.path };
    }
    return { writable: true, readable: true, policy: "pa_folder", absPath: entry.absPath, relPath: entry.path };
  }
  if (isGitTracked(entry.absPath) && !isAllowed(entry.path)) {
    return { writable: false, readable: true, reason: "tracked in Git (read-only)", absPath: entry.absPath, relPath: entry.path };
  }
  return { writable: true, readable: true, policy: "referenced", absPath: entry.absPath, relPath: entry.path };
}

// Creates <project>/.personal-assistant/ on first write, verifying its Git exclude before any file is written.
export function ensurePersonalAssistantDir(
  projectRoot: string,
  projectId: string,
  allowedRoots: readonly string[],
  homeDir?: string,
): string {
  const canonicalRoot = canonicalizePath(projectRoot, homeDir);
  const seg = inspectPathSegments(canonicalRoot, PA_DIR);
  if (seg === "symlink") throw new PathSafetyError(".personal-assistant is a symlink");
  if (seg !== "ok") throw new PathSafetyError(".personal-assistant is not a directory");
  const paDir = resolveSafePath(join(canonicalRoot, PA_DIR), canonicalRoot, allowedRoots, homeDir);
  if (paDir !== join(canonicalRoot, PA_DIR)) {
    throw new PathSafetyError(".personal-assistant path is redirected");
  }
  const existingDir = lstatSync(paDir, { throwIfNoEntry: false });
  if (existingDir && !existingDir.isDirectory()) {
    throw new PathSafetyError(".personal-assistant is not a directory");
  }
  const configPath = join(paDir, "config.yaml");
  const probeTemp = atomicTempName();
  // Write and verify Git exclude BEFORE creating any file inside .personal-assistant/.
  ensureDirGitIgnored(configPath, probeTemp, paDir);
  mkdirSync(paDir, { recursive: true, mode: 0o700 });
  if (!lstatSync(configPath, { throwIfNoEntry: false })) {
    atomicWrite(configPath, stringify({ id: projectId }), {
      tempName: probeTemp,
      expected: null,
      beforeWrite: assertGitIgnored,
      validate: () => {
        if (inspectPathSegments(canonicalRoot, PA_CONFIG_FILE) !== "ok") {
          throw new PathSafetyError("Project config.yaml is a symlink or invalid");
        }
        assertGitIgnored(configPath);
      },
    });
  } else if (!isPlainPath(configPath, "file")) {
    throw new PathSafetyError("Project config.yaml is not a regular file");
  }
  return paDir;
}

export type OwnedBackup = { path: string; sha256: string };

// Backs up existing project files into <project>/.personal-assistant/history/ under full confinement and Git-ignore checks.
export function backupToPaHistory(
  projectRoot: string,
  projectId: string,
  allowedRoots: readonly string[],
  sourcePaths: readonly string[],
  homeDir?: string,
): OwnedBackup[] {
  try {
    const canonicalRoot = canonicalizePath(projectRoot, homeDir);
    const paDir = ensurePersonalAssistantDir(canonicalRoot, projectId, allowedRoots, homeDir);
    const historyRel = `${PA_DIR}/history`;
    if (inspectPathSegments(canonicalRoot, historyRel) !== "ok") {
      throw new PathSafetyError(".personal-assistant/history is a symlink or invalid");
    }
    const historyDir = resolveSafePath(join(canonicalRoot, historyRel), canonicalRoot, allowedRoots, homeDir);
    if (historyDir !== join(canonicalRoot, historyRel)) {
      throw new PathSafetyError(".personal-assistant/history path is redirected");
    }
    const stat = lstatSync(historyDir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new PathSafetyError(".personal-assistant/history is not a directory");

    const entries = sourcePaths.flatMap((candidate, index) => {
      const safeSource = resolveSafePath(candidate, canonicalRoot, allowedRoots, homeDir);
      const content = readRegularFile(safeSource);
      return content === undefined ? [] : [{ index, name: basename(safeSource), content }];
    });
    if (entries.length === 0) return [];

    const batchName = `batch-${Date.now()}-${randomUUID()}`;
    const batchDir = join(historyDir, batchName);
    const tempName = atomicTempName();
    ensureDirGitIgnored(join(batchDir, "0-probe"), tempName, paDir);
    const created: OwnedBackup[] = [];
    for (const { index, name, content } of entries) {
      const destRel = `${historyRel}/${batchName}/${index}-${name}`;
      const dest = resolveSafePath(join(canonicalRoot, destRel), canonicalRoot, allowedRoots, homeDir);
      if (dest !== join(canonicalRoot, destRel)) throw new PathSafetyError("Backup destination is redirected");
      atomicWrite(dest, content, {
        tempName,
        expected: null,
        beforeWrite: assertGitIgnored,
        validate: () => {
          if (inspectPathSegments(canonicalRoot, destRel) !== "ok") {
            throw new PathSafetyError("Backup destination is a symlink or invalid");
          }
          assertGitIgnored(dest);
        },
      });
      created.push({ path: destRel, sha256: Bun.CryptoHasher.hash("sha256", content, "hex") });
    }
    return created;
  } catch (error) {
    if (error instanceof PathSafetyError) throw error;
    throw new PathSafetyError("Could not write backup to .personal-assistant/history");
  }
}

// Writes the permanent pre-adoption snapshot for a file once; never overwrites an existing snapshot.
export function writePreAdoptionSnapshot(
  projectRoot: string,
  projectId: string,
  allowedRoots: readonly string[],
  relPath: string,
  originalContent: string,
  homeDir?: string,
): { created: boolean; path: string; absPath: string } {
  try {
    const canonicalRoot = canonicalizePath(projectRoot, homeDir);
    const preAdoptRel = `${PA_DIR}/history/pre-adoption`;
    const key = Bun.CryptoHasher.hash("sha256", relPath, "hex").slice(0, 12);
    const safeName = (basename(relPath).replace(/[^A-Za-z0-9._-]/g, "_") || "file.md").slice(-120);
    const destRel = `${preAdoptRel}/${key}-${safeName}`;
    // Check path segments before creating .personal-assistant/ so a symlinked history dir never mutates disk.
    if (
      inspectPathSegments(canonicalRoot, PA_DIR) !== "ok" ||
      inspectPathSegments(canonicalRoot, `${PA_DIR}/history`) !== "ok" ||
      inspectPathSegments(canonicalRoot, preAdoptRel) !== "ok" ||
      inspectPathSegments(canonicalRoot, destRel) !== "ok"
    ) {
      throw new PathSafetyError(".personal-assistant/history/pre-adoption is a symlink or invalid");
    }
    const dest = resolveSafePath(join(canonicalRoot, destRel), canonicalRoot, allowedRoots, homeDir);
    if (dest !== join(canonicalRoot, destRel)) {
      throw new PathSafetyError("Pre-adoption snapshot destination is redirected");
    }
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile()) throw new PathSafetyError("Pre-adoption snapshot path is not a regular file");
      return { created: false, path: destRel, absPath: dest };
    }
    const paDir = ensurePersonalAssistantDir(canonicalRoot, projectId, allowedRoots, homeDir);
    const tempName = atomicTempName();
    ensureDirGitIgnored(dest, tempName, paDir);
    try {
      atomicWrite(dest, originalContent, {
        tempName,
        expected: null,
        beforeWrite: assertGitIgnored,
        validate: () => {
          if (inspectPathSegments(canonicalRoot, destRel) !== "ok") {
            throw new PathSafetyError("Pre-adoption snapshot path is a symlink or invalid");
          }
          assertGitIgnored(dest);
        },
      });
      return { created: true, path: destRel, absPath: dest };
    } catch (error) {
      if (error instanceof WriteConflictError) {
        const raced = lstatSync(dest, { throwIfNoEntry: false });
        if (raced?.isFile()) return { created: false, path: destRel, absPath: dest };
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof PathSafetyError) throw error;
    throw new PathSafetyError("Could not write pre-adoption snapshot");
  }
}
