import * as fs from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { randomUUID } from "node:crypto";
import { dlopen, FFIType } from "bun:ffi";
import { assertConfinedPath } from "@pa/shared/paths";
import { buildChildEnv, validateRelativeSubpath } from "@pa/shared";

export const resolveSafePath = assertConfinedPath;

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function readRegularFile(
  path: string,
  maxBytes?: number,
): Buffer | undefined {
  try {
    const fd = fs.openSync(
      path,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      if (!fs.fstatSync(fd).isFile())
        throw new Error("Expected a regular file");
      if (maxBytes === undefined) return fs.readFileSync(fd);
      const bytes = Buffer.alloc(maxBytes);
      return bytes.subarray(0, fs.readSync(fd, bytes));
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export function readText(path: string, maxBytes?: number): string | undefined {
  return readRegularFile(path, maxBytes)?.toString("utf8");
}

export const TEMP_PROBE = ".pa-probe.tmp";

export class WriteConflictError extends Error {}

const libSystem = dlopen("libSystem.B.dylib", {
  renamex_np: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
    returns: FFIType.i32,
  },
});
const RENAME_SWAP = 0x2;
const RENAME_EXCL = 0x4;

function renameX(from: string, to: string, flags: number): boolean {
  return (
    libSystem.symbols.renamex_np(
      Buffer.from(`${from}\0`),
      Buffer.from(`${to}\0`),
      flags,
    ) === 0
  );
}

export const atomicTempName = () => `.pa-${randomUUID()}.tmp`;

type WriteOptions = {
  tempName?: string;
  validate?: () => void;
  beforeWrite?: (temp: string) => void;
  expected?: string | null;
};

// Publishes the temp file; with `expected`, never replaces content the user saved after the snapshot.
function publish(
  temp: string,
  path: string,
  expected: string | null | undefined,
): void {
  if (expected === undefined) return fs.renameSync(temp, path);
  if (expected === null) {
    if (renameX(temp, path, RENAME_EXCL)) return;
    if (fs.lstatSync(path, { throwIfNoEntry: false }))
      throw new WriteConflictError("File appeared while applying");
    return fs.renameSync(temp, path);
  }
  if (!renameX(temp, path, RENAME_SWAP)) {
    if (readText(path) !== expected)
      throw new WriteConflictError("File changed while applying");
    return fs.renameSync(temp, path);
  }
  if (readText(temp) !== expected) {
    renameX(temp, path, RENAME_SWAP);
    throw new WriteConflictError("File changed while applying");
  }
}

export function atomicWrite(
  path: string,
  content: string | Uint8Array,
  options: WriteOptions = {},
): void {
  const dir = dirname(path);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(path, { throwIfNoEntry: false });
  const temp = join(dir, options.tempName ?? atomicTempName());
  const fd = fs.openSync(
    temp,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      if (existing?.isFile()) fs.fchmodSync(fd, existing.mode & 0o777);
      options.beforeWrite?.(temp);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    options.validate?.();
    publish(temp, path, options.expected);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export class PathSafetyError extends Error {}

const gitEnv = () => buildChildEnv();
const gitCmd = ({ cwd, args, literal = true }: GitStep) => [
  "git",
  ...(literal ? ["--literal-pathspecs"] : []),
  "-C",
  cwd,
  ...args,
];

function git(cwd: string, args: string[], literal = true) {
  return Bun.spawnSync({
    cmd: gitCmd({ cwd, args, literal }),
    env: gitEnv(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 3000,
    killSignal: "SIGKILL",
  });
}

type GitStep = { cwd: string; args: string[]; literal?: boolean };
type GitOutcome = { code: number | null; stdout: string };
type GitSteps<T> = Generator<GitStep, T, GitOutcome>;

function runGitSync<T>(steps: GitSteps<T>): T {
  for (let next = steps.next(); ;) {
    if (next.done) return next.value;
    const result = git(next.value.cwd, next.value.args, next.value.literal);
    next = steps.next({
      code:
        result.signalCode || result.exitedDueToTimeout ? null : result.exitCode,
      stdout: result.stdout.toString(),
    });
  }
}

// Same git steps without blocking the event loop; aborting the signal kills the running git child.
async function runGitAsync<T>(
  steps: GitSteps<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let next = steps.next(); ;) {
    if (next.done) return next.value;
    if (signal?.aborted) throw new PathSafetyError("Git check cancelled");
    const child = Bun.spawn({
      cmd: gitCmd(next.value),
      env: gitEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
      killSignal: "SIGKILL",
      ...(signal ? { signal } : {}),
    });
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    next = steps.next({ code: child.signalCode ? null : code, stdout });
  }
}

function* isIgnored(gitRoot: string, relPath: string): GitSteps<boolean> {
  // check-ignore rejects literal pathspec magic; ./ keeps leading colons literal.
  const result = yield {
    cwd: gitRoot,
    args: ["check-ignore", "-q", "--", `./${relPath}`],
    literal: false,
  };
  if (result.code !== 0 && result.code !== 1)
    throw new PathSafetyError("Git ignore check failed");
  return result.code === 0;
}

function* gitRootOf(dir: string): GitSteps<string | null> {
  if (!hasGitMarker(dir)) return null;
  let existingDir = dir;
  while (!fs.existsSync(existingDir)) existingDir = dirname(existingDir);
  const root = yield {
    cwd: existingDir,
    args: ["rev-parse", "--show-toplevel"],
  };
  if (root.code !== 0)
    throw new PathSafetyError("Cannot identify Git worktree");
  return root.stdout.replace(/\r?\n$/, "");
}

export function gitWorktreeRoot(dir: string): string | null {
  return runGitSync(gitRootOf(dir));
}

export function assertGitIgnored(path: string): void {
  runGitSync(
    (function* () {
      const gitRoot = yield* gitRootOf(dirname(path));
      if (
        gitRoot !== null &&
        !(yield* isIgnored(gitRoot, relative(gitRoot, path)))
      ) {
        throw new PathSafetyError("Meeting output is not ignored by Git");
      }
    })(),
  );
}

export function isGitIgnored(path: string): boolean {
  return runGitSync(
    (function* () {
      const gitRoot = yield* gitRootOf(dirname(path));
      if (gitRoot === null) return true;
      return yield* isIgnored(gitRoot, relative(gitRoot, path));
    })(),
  );
}

function* isTracked(gitRoot: string, relPath: string): GitSteps<boolean> {
  const tracked = yield {
    cwd: gitRoot,
    args: ["ls-files", "--error-unmatch", "--", relPath],
  };
  if (tracked.code === 0) return true;
  if (tracked.code === 1) return false;
  throw new PathSafetyError("Git index check failed");
}

type Repo = {
  root: string;
  index: string;
  tracked?: { stamp: string; files: Set<string> };
};
const repoCache = new Map<string, { stamp: string; repo: Repo }>();
const statStamp = (path: string) => {
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  return stat
    ? `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
    : "none";
};

// A plain .git directory, or a worktree's "gitdir:" file, names the repo without asking git.
function repoFromMarker(
  root: string,
  marker: string,
  stat: fs.Stats,
): Repo | null {
  if (stat.isDirectory())
    return fs.existsSync(join(marker, "HEAD"))
      ? { root, index: join(marker, "index") }
      : null;
  if (!stat.isFile()) return null;
  const gitDir = /^gitdir: (.+)$/m
    .exec(fs.readFileSync(marker, "utf8"))?.[1]
    ?.trim();
  return gitDir ? { root, index: join(resolve(root, gitDir), "index") } : null;
}

function repoFromGit(dir: string): Repo {
  const result = git(dir, [
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
  ]);
  const [root, gitDir] = result.stdout.toString().split(/\r?\n/);
  if (result.exitCode !== 0 || !root || !gitDir)
    throw new PathSafetyError("Cannot identify Git worktree");
  return { root, index: join(gitDir, "index") };
}

// Worktree root and index file of `dir`'s repo, found once per nearest .git marker until that marker changes.
function repoOf(dir: string): Repo | null {
  let existingDir = dir;
  while (!fs.existsSync(existingDir)) existingDir = dirname(existingDir);
  for (let cursor = existingDir; ; cursor = dirname(cursor)) {
    const marker = join(cursor, ".git");
    const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (stat) {
      const stamp = `${stat.ino}:${stat.mtimeMs}`;
      const cached = repoCache.get(marker);
      if (cached?.stamp === stamp) return cached.repo;
      const repo = repoFromMarker(cursor, marker, stat) ?? repoFromGit(cursor);
      repoCache.set(marker, { stamp, repo });
      return repo;
    }
    if (cursor === dirname(cursor)) return null;
  }
}

// Lists the repo's tracked files once per index state, so each check is a set lookup instead of a git process.
export function isGitTracked(path: string): boolean {
  const repo = repoOf(dirname(path));
  if (repo === null) return false;
  const stamp = statStamp(repo.index);
  if (repo.tracked?.stamp !== stamp) {
    const result = git(repo.root, ["ls-files", "-z"]);
    if (result.exitCode !== 0)
      throw new PathSafetyError("Git index check failed");
    repo.tracked = {
      stamp,
      files: new Set(result.stdout.toString().split("\0").filter(Boolean)),
    };
  }
  const rel = relative(repo.root, path);
  // A path outside git's own view of the root keeps the old answer: git itself fails the check.
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    return runGitSync(isTracked(repo.root, rel));
  if (repo.tracked.files.has(rel)) return true;
  const dirPrefix = `${rel}/`;
  for (const file of repo.tracked.files)
    if (file.startsWith(dirPrefix)) return true;
  // Git lists names in its own Unicode form, so a non-ASCII miss asks git itself.
  return /[^\x00-\x7f]/.test(rel) && runGitSync(isTracked(repo.root, rel));
}

function* assertUntracked(
  gitRoot: string,
  relPath: string,
  label: string,
): GitSteps<void> {
  if (yield* isTracked(gitRoot, relPath))
    throw new PathSafetyError(`${label} is already tracked in Git`);
}

export function assertGitUntracked(path: string): void {
  runGitSync(
    (function* () {
      const gitRoot = yield* gitRootOf(dirname(path));
      if (gitRoot !== null)
        yield* assertUntracked(
          gitRoot,
          relative(gitRoot, path),
          "Meeting output",
        );
    })(),
  );
}

type RawGitStatus =
  { kind: "safe" } | { kind: "unignored"; gitRoot: string; relDir: string };

function hasGitMarker(dir: string): boolean {
  for (let cursor = dir; ; cursor = dirname(cursor)) {
    if (fs.lstatSync(join(cursor, ".git"), { throwIfNoEntry: false }))
      return true;
    if (cursor === dirname(cursor)) return false;
  }
}

function* rawPathGitSteps(targetFilePath: string): GitSteps<RawGitStatus> {
  const target = resolveSafePath(targetFilePath, "/", ["/"]);
  const gitRoot = yield* gitRootOf(dirname(target));
  if (gitRoot === null) return { kind: "safe" };
  const relFile = relative(gitRoot, target);
  if (validateRelativeSubpath(relFile))
    throw new PathSafetyError("Raw path is outside Git worktree");
  yield* assertUntracked(gitRoot, relFile, "Raw transcript");
  const relDir = dirname(relFile);
  if (
    (yield* isIgnored(gitRoot, relFile)) &&
    (yield* isIgnored(gitRoot, join(relDir, TEMP_PROBE)))
  )
    return { kind: "safe" };
  if (validateRelativeSubpath(relDir))
    throw new PathSafetyError("Cannot exclude the entire Git worktree");
  return { kind: "unignored", gitRoot, relDir };
}

export function inspectRawPathGit(targetFilePath: string): RawGitStatus {
  return runGitSync(rawPathGitSteps(targetFilePath));
}

export function inspectRawPathGitAsync(
  targetFilePath: string,
  signal?: AbortSignal,
): Promise<RawGitStatus> {
  return runGitAsync(rawPathGitSteps(targetFilePath), signal);
}

export function assertRawPathGitSafe(targetFilePath: string): void {
  if (inspectRawPathGit(targetFilePath).kind !== "safe") {
    throw new PathSafetyError("Raw transcript is not ignored by Git");
  }
}

function appendRawGitExcludeRule(gitRoot: string, rule: string): void {
  const result = git(gitRoot, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]);
  if (!result.success)
    throw new PathSafetyError("Cannot locate Git exclude file");
  const common = git(gitRoot, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!common.success)
    throw new PathSafetyError("Cannot locate common Git directory");
  const path = join(
    common.stdout.toString().replace(/\r?\n$/, ""),
    "info",
    "exclude",
  );
  const parent = dirname(path);
  // The absolute --git-path result may already have followed a symlink.
  if (
    result.stdout.toString().replace(/\r?\n$/, "") !== path ||
    fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink() ||
    fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new PathSafetyError("Git exclude path is redirected");
  }
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(
    path,
    fs.constants.O_RDWR |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK,
    0o600,
  );
  try {
    if (!fs.fstatSync(fd).isFile())
      throw new PathSafetyError("Git exclude must be a regular file");
    const existing = fs.readFileSync(fd, "utf8");
    if (existing.split(/\r?\n/).includes(rule)) return;
    fs.writeFileSync(
      fd,
      `${existing && !existing.endsWith("\n") ? "\n" : ""}${rule}\n`,
    );
  } finally {
    fs.closeSync(fd);
  }
}

export function appendGitExclude(gitRoot: string, relDir: string): void {
  if (validateRelativeSubpath(relDir))
    throw new PathSafetyError("Invalid raw directory for Git exclusion");
  appendRawGitExcludeRule(gitRoot, `/${relDir.replace(/[?*\[\]]/g, "\\$&")}/`);
}

// Ensures target and its temp sibling are untracked and excluded locally in Git, then verifies both are ignored.
export function ensureDirGitIgnored(
  targetFilePath: string,
  tempName: string,
  excludeDirPath?: string,
): void {
  const dir = dirname(targetFilePath);
  const gitRoot = gitWorktreeRoot(dir);
  if (gitRoot === null) return;
  assertGitUntracked(targetFilePath);
  const relExclude = relative(gitRoot, excludeDirPath ?? dir);
  appendGitExclude(gitRoot, relExclude);
  assertGitIgnored(targetFilePath);
  assertGitIgnored(join(dir, tempName));
}

// File-scoped local Git exclude for meeting outputs placed in a shared non-hidden directory (e.g. docs/).
export function ensureFileGitIgnored(
  targetFilePath: string,
  tempName: string,
): void {
  const dir = dirname(targetFilePath);
  const gitRoot = gitWorktreeRoot(dir);
  if (gitRoot === null) return;
  assertGitUntracked(targetFilePath);
  const relFile = relative(gitRoot, targetFilePath);
  if (validateRelativeSubpath(relFile))
    throw new PathSafetyError("Meeting output is outside Git worktree");
  const relDir = dirname(relFile);
  const escape = (p: string) => p.replace(/[?*\[\]]/g, "\\$&");
  appendRawGitExcludeRule(gitRoot, `/${escape(relFile)}`);
  const tempPattern =
    relDir === "." ? "/.pa-*.tmp" : `/${escape(relDir)}/.pa-*.tmp`;
  appendRawGitExcludeRule(gitRoot, tempPattern);
  assertGitIgnored(targetFilePath);
  assertGitIgnored(join(dir, tempName));
}

export function ensureRawPathGitSafe(target: string): void {
  const status = inspectRawPathGit(target);
  if (status.kind === "unignored") {
    appendGitExclude(status.gitRoot, status.relDir);
    assertRawPathGitSafe(target);
  }
}

export function backupFiles(
  paths: readonly string[],
  backupDir: string,
  routeRoot: string,
  allowedRoots: readonly string[],
): void {
  const batch = join(backupDir, `batch-${Date.now()}-${randomUUID()}`);
  paths.forEach((candidate, index) => {
    const content = readRegularFile(
      resolveSafePath(candidate, routeRoot, allowedRoots),
    );
    if (content === undefined) return;
    const path = resolveSafePath(
      join(batch, `${index}-${basename(candidate)}`),
      backupDir,
      [backupDir],
    );
    atomicWrite(path, content);
  });
}

export function pruneBackups(backupDir: string, now = Date.now()): void {
  for (const item of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (!item.isDirectory() || !item.name.startsWith("batch-")) continue;
    const path = join(backupDir, item.name);
    if (now - fs.lstatSync(path).mtimeMs > 30 * 86400_000)
      fs.rmSync(path, { recursive: true });
  }
}
