import * as fs from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { assertConfinedPath } from "@pa/shared/paths";
import { validateRelativeSubpath } from "@pa/shared";

export const resolveSafePath = assertConfinedPath;

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readRegularFile(path: string): Buffer | undefined {
  try {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("Expected a regular file");
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export function readText(path: string): string | undefined {
  return readRegularFile(path)?.toString("utf8");
}

export const TEMP_PROBE = ".pa-probe.tmp";

export class WriteConflictError extends Error {}

export function atomicWrite(path: string, content: string | Uint8Array, validate: () => void = () => {}, beforeWrite: (temp: string) => void = () => {}): void {
  const dir = dirname(path);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(path, { throwIfNoEntry: false });
  const temp = join(dir, `.pa-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    try {
      if (existing?.isFile()) fs.fchmodSync(fd, existing.mode & 0o777);
      beforeWrite(temp);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    validate();
    fs.renameSync(temp, path);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export class PathSafetyError extends Error {}

function git(cwd: string, args: string[], literal = true) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("GIT_")));
  return Bun.spawnSync({
    cmd: ["git", ...(literal ? ["--literal-pathspecs"] : []), "-C", cwd, ...args],
    env, stdout: "pipe", stderr: "pipe", timeout: 3000, killSignal: "SIGKILL",
  });
}

function isIgnored(gitRoot: string, relPath: string): boolean {
  // check-ignore rejects literal pathspec magic; ./ keeps leading colons literal.
  const result = git(gitRoot, ["check-ignore", "-q", "--", `./${relPath}`], false);
  if (result.exitCode !== 0 && (result.exitCode !== 1 || result.signalCode || result.exitedDueToTimeout)) {
    throw new PathSafetyError("Git ignore check failed");
  }
  return result.exitCode === 0;
}

function gitRootOf(dir: string): string | null {
  if (!hasGitMarker(dir)) return null;
  let existingDir = dir;
  while (!fs.existsSync(existingDir)) existingDir = dirname(existingDir);
  const root = git(existingDir, ["rev-parse", "--show-toplevel"]);
  if (!root.success) throw new PathSafetyError("Cannot identify Git worktree");
  return root.stdout.toString().replace(/\r?\n$/, "");
}

export function assertGitIgnored(path: string): void {
  const gitRoot = gitRootOf(dirname(path));
  if (gitRoot !== null && !isIgnored(gitRoot, relative(gitRoot, path))) {
    throw new PathSafetyError("Temporary raw transcript would not be ignored by Git");
  }
}

type RawGitStatus = { kind: "safe" } | { kind: "unignored"; gitRoot: string; relDir: string };

function hasGitMarker(dir: string): boolean {
  for (let cursor = dir; ; cursor = dirname(cursor)) {
    if (fs.lstatSync(join(cursor, ".git"), { throwIfNoEntry: false })) return true;
    if (cursor === dirname(cursor)) return false;
  }
}

export function inspectRawPathGit(targetFilePath: string): RawGitStatus {
  const target = resolveSafePath(targetFilePath, "/", ["/"]);
  const gitRoot = gitRootOf(dirname(target));
  if (gitRoot === null) return { kind: "safe" };
  const relFile = relative(gitRoot, target);
  if (validateRelativeSubpath(relFile)) throw new PathSafetyError("Raw path is outside Git worktree");
  const tracked = git(gitRoot, ["ls-files", "--error-unmatch", "--", relFile]);
  if (tracked.success) throw new PathSafetyError("Raw transcript is already tracked in Git");
  if (tracked.exitCode !== 1 || tracked.signalCode || tracked.exitedDueToTimeout) throw new PathSafetyError("Git index check failed");
  const relDir = dirname(relFile);
  if (isIgnored(gitRoot, relFile) && isIgnored(gitRoot, join(relDir, TEMP_PROBE))) return { kind: "safe" };
  if (validateRelativeSubpath(relDir)) throw new PathSafetyError("Cannot exclude the entire Git worktree");
  return { kind: "unignored", gitRoot, relDir };
}

export function assertRawPathGitSafe(targetFilePath: string): void {
  if (inspectRawPathGit(targetFilePath).kind !== "safe") {
    throw new PathSafetyError("Raw transcript is not ignored by Git");
  }
}

export function appendGitExclude(gitRoot: string, relDir: string): void {
  if (validateRelativeSubpath(relDir)) throw new PathSafetyError("Invalid raw directory for Git exclusion");
  const result = git(gitRoot, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
  if (!result.success) throw new PathSafetyError("Cannot locate Git exclude file");
  const common = git(gitRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.success) throw new PathSafetyError("Cannot locate common Git directory");
  const path = join(common.stdout.toString().replace(/\r?\n$/, ""), "info", "exclude");
  const parent = dirname(path);
  // The absolute --git-path result may already have followed a symlink.
  if (result.stdout.toString().replace(/\r?\n$/, "") !== path ||
      fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink() ||
      fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new PathSafetyError("Git exclude path is redirected");
  }
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const rule = `/${relDir.replace(/[?*\[\]]/g, "\\$&")}/`;
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new PathSafetyError("Git exclude must be a regular file");
    const existing = fs.readFileSync(fd, "utf8");
    if (existing.split(/\r?\n/).includes(rule)) return;
    fs.writeFileSync(fd, `${existing && !existing.endsWith("\n") ? "\n" : ""}${rule}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

export function ensureRawPathGitSafe(target: string): void {
  const status = inspectRawPathGit(target);
  if (status.kind === "unignored") {
    appendGitExclude(status.gitRoot, status.relDir);
    assertRawPathGitSafe(target);
  }
}

export function backupFiles(paths: readonly string[], backupDir: string, routeRoot: string, allowedRoots: readonly string[]): void {
  const batch = join(backupDir, `batch-${Date.now()}-${randomUUID()}`);
  paths.forEach((candidate, index) => {
    const content = readRegularFile(resolveSafePath(candidate, routeRoot, allowedRoots));
    if (content === undefined) return;
    const path = resolveSafePath(join(batch, `${index}-${basename(candidate)}`), backupDir, [backupDir]);
    atomicWrite(path, content);
  });
}

export function pruneBackups(backupDir: string, now = Date.now()): void {
  for (const item of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (!item.isDirectory() || !item.name.startsWith("batch-")) continue;
    const path = join(backupDir, item.name);
    if (now - fs.lstatSync(path).mtimeMs > 30 * 86400_000) fs.rmSync(path, { recursive: true });
  }
}
