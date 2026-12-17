import { type Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { type T3ThreadRow, type T3ThreadShow, type TodoStatus, type WishCoverage } from "@pa/shared";
import { assertSandboxed, canonicalizePath, hasGitPathSegment, isPlainPath } from "@pa/shared/paths";
import { z } from "zod";
import { getProjectKnownIds, derivedWishFrom, canRestoreRun, indexLogEvents, listDerivedItems, syncProjectLogToIndex, itemOrigin, listUserAddedItems } from "../core/activityIndex";
import { appendLogEvents, AppliedEventSchema, type ActivityEvent } from "../core/activityLog";
import { sameRoot } from "../core/catalog";
import { buildProjectDigest } from "../core/digest";
import {
  buildThreadExtractionPrompt,
  ThreadExtractionSchema,
  validateAndConvertThreadExtraction,
} from "../core/extractThreads";
import {
  backupToPaHistory,
  writePreAdoptionSnapshot,
  classifyListWrite,
  computeEffectiveMap,
  ensurePersonalAssistantDir,
  inspectPathSegments,
  isInsidePaDir,
  PA_DIR,
  type EffectiveMap,
} from "../core/fileMap";
import {
  ackInboxEntries,
  appendInboxDirEntries,
  cacheBaseHashCounts,
  ENTRY_MARK,
  formatCacheEntry,
  getAckedEntryIds,
  isInboxFileMode,
  markInboxEntriesTrimmed,
  parseCacheEntries,
  parseOrdinalId,
  readPendingInboxEntries,
  selectInboxBatch,
  trimAckedCachePrefix,
  verifyPendingCacheBatch,
  type InboxEntry,
} from "../core/inbox";
import { workChanges } from "../core/workChanges";
import { adoptWishesText } from "./wishesAdopt";
import { rollbackPreAdoptionSnapshot } from "../todos/adopt";
import { wishAliases } from "../core/mergeItems";
import { applySheetOperation, type SheetOperation } from "../core/sheetOperation";
import { prepareSheetText, type SheetRefusal, SheetWriteError } from "../core/sheetFile";
import { createProjectLocks } from "../core/projectLock";
import { type ProviderRunner, ProviderError } from "../core/providers";
import { type FileMapEntry, type ProjectRegistry, type RegistryEntry } from "../core/registry";
import { assertGitIgnored, atomicTempName, atomicWrite, ensureDirGitIgnored, PathSafetyError, readText, resolveSafePath, WriteConflictError } from "../core/safety";
import { getKv, setKv } from "../core/state";
import { createProjectWriter, type ProjectWriter } from "../core/writer";
import { fencedLines, parseTodoLines, splitLinesPreservingEndings } from "../todos/parser";
import { MAX_BYTES, readTodos } from "../todos/todos";
import { applyWishEdit, type WishEdit, WishEditError } from "./wishesEdit";
import {
  computeDerivedWishStatus,
  computeEffectiveWishStatus,
  emptyWishes,
  parseWishes,
  type LinkedTodoSummary,
  type Source,
  type WishesModel,
} from "./wishesMarkdown";

export const WISHES_DIR = ".chat-wishes";
export const WISHES_FILE = "wishes.md";
export const CACHE_FILE = "cache.md";
const HISTORY_DIR = "history";
const HISTORY_KEEP = 10;
const SHOW_MESSAGES = 20;
const ENTRY_MAX_CHARS = 3000;
const SEEN_MAX = 200;
const QUIET_MS = 2 * 60_000;
// Bounds one extraction batch's prompt; a longer backlog is imported over several runs in source order.
const BATCH_MAX_CHARS = 40_000;
const BATCH_MAX_ENTRIES = 20;
const FOLD_DEADLINE_MS = 5 * 60_000;
// Each consecutive failure after the first doubles the scheduled retry delay, up to this cap.
const BACKOFF_MAX_MS = 6 * 60 * 60_000;
// Scheduled extractions stop after this many consecutive failures; a manual run still runs.
const PAUSE_AFTER_FAILURES = 5;
const ENABLED_AT_KEY = "automations.chat_wishes.enabled_at";
// An editor's pause lasts this long after its last sign of use (an edit or input), so a left-open editor stops pausing.
const EDIT_LEASE_MS = 5 * 60_000;
const MANUAL_PREFIX = "manual:";
const seenKey = (threadId: string) => `automations.chat_wishes.thread.${threadId}`;
const foldKey = (root: string) => `automations.chat_wishes.fold.${root}`;
const mergeKey = (root: string) => `automations.chat_wishes.merge.${root}`;

const TEMPLATE = "# Chat wishes\n";

const SeenSchema = z.object({ updatedAt: z.string(), hashes: z.array(z.string()), final: z.string().nullable() });
type Seen = z.infer<typeof SeenSchema>;

export type WishesProject = { projectId: string; name: string; root: string };
// Folders added by hand live in the project registry, which also decides whether a folder may be a project at all.
export type ManualProjects = {
  list(): { name: string; root: string }[];
  add(name: string, root: string): "ok" | "invalid_root" | "exists";
  remove(root: string): boolean;
  admits(root: string): boolean;
};
export type WishesDiscovery = () => { ok: true; projects: WishesProject[] } | { ok: false; reason: "t3_discovery" };
type WishesConfig = { enabled: boolean; fold_interval_min: number; exclude_roots: string[] };

const StoredMergeSchema = z.object({
  lastAttemptAt: z.iso.datetime().nullable(),
  lastSuccessAt: z.iso.datetime().nullable(),
  result: z.enum(["folded", "skipped", "conflict", "rejected", "failed"]).nullable(),
  reason: z.enum(["empty", "not_quiet", "interval", "disabled", "conflict", "too_short", "provider", "timeout", "io"]).nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastFailure: z.string().regex(/^(conflict:conflict|rejected:too_short|failed:(provider|timeout|io))$/).nullable().default(null),
});
type StoredMerge = z.infer<typeof StoredMergeSchema>;
type MergeStatus = Omit<StoredMerge, "lastFailure"> & { running: boolean; nextEligibleAt: string | null };
// `revision` names the file content the list was read from; an edit made against another revision is refused.
type WishList = WishesModel & { state: "ready" | "missing" | "unreadable"; updatedAt: string | null; revision: string | null };
type ChatWishesProject = WishesProject & {
  registryId?: string | null;
  parentId?: string | null;
  parentOverride?: string | null;
  manual: boolean;
  editing: boolean;
  eligible: boolean;
  /** `path` is the absolute wishes file the list was read from, after any config.yaml override. */
  list: WishList & { path: string | null };
  cache: { pending: number; oldestAt: string | null };
  merge: MergeStatus;
  health: "ok" | "merging" | "queued" | "problem";
  healthReason: string | null;
};
export type ChatWishesResponse = {
  version: 1; enabled: boolean; intervalMin: number; observedAt: string; discoveryError: string | null; syncing: boolean;
  projects: ChatWishesProject[];
};

export type WishesT3 = {
  listThreads(projectId: string): Promise<T3ThreadRow[]>;
  showThread(threadId: string, messages?: number): Promise<T3ThreadShow>;
};

const hash = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex").slice(0, 16);
const clip = (text: string) => text.length > ENTRY_MAX_CHARS ? `${text.slice(0, ENTRY_MAX_CHARS)}…` : text;

function makeInboxEntry(kind: "user" | "final", row: T3ThreadRow, text: string, at: string): InboxEntry {
  const body = clip(text.trim());
  const title = row.title.replace(/\s+/g, " ").trim() || "Untitled";
  const link = row.link && !/[\s<>]/.test(row.link) ? row.link : null;
  const entryId = `thr_${hash(`${row.threadId}:${kind}:${at}:${body}`)}`;
  return { v: 1, entryId, kind, threadId: row.threadId, title, link, occurredAt: at, text: body };
}

// Output never follows a symlink, so a planted link can't send writes outside the project.
function ownDir(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new PathSafetyError(`${path} is not a plain directory`);
  return path;
}

function ownFile(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${path} is not a plain file`);
  return path;
}

// Keeps legacy `.chat-wishes/` out of `git status` without touching tracked files.
function excludeFromGit(root: string, dirName = WISHES_DIR): void {
  try {
    const info = join(root, ".git", "info");
    if (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isDirectory()) return;
    if (!lstatSync(info, { throwIfNoEntry: false })?.isDirectory()) return;
    const exclude = ownFile(join(info, "exclude"));
    assertSandboxed(exclude);
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (current.split("\n").some((line) => line.trim() === `${dirName}/`)) return;
    appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${dirName}/\n`);
  } catch {
    // Best effort: an odd .git layout only means the folder shows up in `git status`.
  }
}

// Retained helper for tests and callers slicing legacy cache.md batches by entry marker.
export function firstEntries(cache: string, maxChars = 60_000): string {
  if (cache.length <= maxChars) return cache;
  const cut = cache.lastIndexOf(ENTRY_MARK, maxChars - ENTRY_MARK.length);
  return cut > 0 ? cache.slice(0, cut) : cache.slice(0, maxChars);
}

type CacheTimes = { mtime: number; oldest: number };

const intervalMs = (config: WishesConfig) => config.fold_interval_min * 60_000;
const isoAt = (time: number) => Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;

function retryDelay(interval: number, failures: number): number {
  return failures <= 1 ? interval : Math.min(interval * 2 ** (failures - 1), Math.max(interval, BACKOFF_MAX_MS));
}

function nextFoldAt(status: Pick<StoredMerge, "lastAttemptAt" | "consecutiveFailures">, cache: CacheTimes, providerReadyAt: number, config: WishesConfig): number {
  if (status.consecutiveFailures >= PAUSE_AFTER_FAILURES) return Infinity;
  const interval = intervalMs(config);
  const retryAt = status.lastAttemptAt === null ? -Infinity : Date.parse(status.lastAttemptAt) + retryDelay(interval, status.consecutiveFailures);
  const quietAt = Math.min(cache.mtime + QUIET_MS, cache.oldest + interval);
  return Math.max(retryAt, quietAt, providerReadyAt);
}

// Default global daily provider run cap for scheduled thread extraction (§6: one global daily cap, meetings first).
const DEFAULT_DAILY_CAP = 200;
const DAY_MS = 24 * 60 * 60_000;
const LEGACY_BACKUP_NAME = /^wishes-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.md$/;

export function createChatWishes(options: {
  db: Database;
  t3: WishesT3;
  discover: WishesDiscovery;
  manual: ManualProjects;
  providers: Pick<ProviderRunner, "complete" | "untrustedReadyAt">;
  config: () => WishesConfig;
  registry?: ProjectRegistry;
  writer?: ProjectWriter;
  allowedRoots?: () => readonly string[];
  homeDir?: string;
  yieldForMeeting?: () => boolean;
  dailyCap?: number;
  now?: () => number;
  log?: (error: string) => void;
}) {
  const { db, t3, providers, registry, homeDir, now = Date.now, log = () => {} } = options;
  const dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;

  const dailyCapReached = (at: number): boolean => {
    try {
      // §6: one global daily cap, meetings first — reserve 20% headroom for meetings when cap >= 5.
      const threadCap = dailyCap >= 5 ? Math.floor(dailyCap * 0.8) : dailyCap;
      const row = db
        .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM provider_runs WHERE occurred_at >= ?")
        .get(at - DAY_MS);
      return (row?.n ?? 0) >= threadCap;
    } catch {
      return false;
    }
  };

  // Fallback lightweight registry adapter when tests construct createChatWishes without a full ProjectRegistry.
  const fallbackMapFor = (root: string, _name: string): { projectId: string; map: EffectiveMap; allowed: string[] } => {
    const projectId = `proj-${hash(root)}`;
    const fileMap: FileMapEntry[] = [
      { kind: "wishes", path: `${WISHES_DIR}/${WISHES_FILE}` },
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}` },
    ];
    const allowed = options.allowedRoots ? [...options.allowedRoots()] : [dirname(root)];
    const map = computeEffectiveMap({ id: projectId, root, fileMap }, [{ id: projectId, root }], allowed, homeDir);
    return { projectId, map, allowed };
  };

  const resolveProject = (
    root: string,
    name = basename(root) || root,
    fresh = true,
  ): { projectId: string; name: string; map: EffectiveMap; allowed: readonly string[] } | null => {
    if (registry) {
      const entry = registry.list().find((item) => sameRoot(item.root, root));
      if (entry) {
        const map = registry.effectiveMap(entry.id, fresh);
        if (!map) return null;
        const allowed = options.allowedRoots ? options.allowedRoots() : [dirname(root)];
        return { projectId: entry.id, name: entry.name || name, map, allowed };
      }
    }
    const fb = fallbackMapFor(root, name);
    return { projectId: fb.projectId, name, map: fb.map, allowed: fb.allowed };
  };

  // Fallback writer for standalone tests that do not inject a shared ProjectWriter.
  const fallbackLocks = createProjectLocks();
  let fallbackWriter: ProjectWriter | undefined;
  const getWriter = (root: string, ctx: { projectId: string; map: EffectiveMap; allowed: readonly string[] }): ProjectWriter => {
    if (options.writer) return options.writer;
    const pseudoRegistry = {
      effectiveMap: (id: string) => (id === ctx.projectId ? ctx.map : null),
      isFileWriteAllowed: () => true,
      list: () => [],
    } as unknown as ProjectRegistry;
    fallbackWriter ??= createProjectWriter({
      db,
      registry: registry ?? pseudoRegistry,
      allowedRoots: () => (options.allowedRoots ? options.allowedRoots() : [dirname(root)]),
      backupDir: join(root, PA_DIR, "history"),
      homeDir,
      locks: fallbackLocks,
      hasOpenWishSession: (r) => editing(r),
      now,
    });
    if (!registry) {
      return createProjectWriter({
        db,
        registry: pseudoRegistry,
        allowedRoots: () => ctx.allowed,
        backupDir: join(root, PA_DIR, "history"),
        homeDir,
        locks: fallbackLocks,
        hasOpenWishSession: (r) => editing(r),
        now,
      });
    }
    return fallbackWriter;
  };

  const readSeen = (threadId: string): Seen | null => {
    try {
      const parsed = SeenSchema.safeParse(JSON.parse(getKv(db, seenKey(threadId)) ?? "null"));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  function enabledAt(): string {
    const stored = getKv(db, ENABLED_AT_KEY);
    if (stored) return stored;
    const at = new Date(now()).toISOString();
    setKv(db, ENABLED_AT_KEY, at);
    return at;
  }

  function manualProjects(): WishesProject[] {
    return options.manual.list().map(({ name, root }) => ({ projectId: `${MANUAL_PREFIX}${hash(root)}`, name, root }));
  }

  // T3 projects first; directories added by hand join them, and stay listed when T3 can't be read.
  function discover(): { projects: WishesProject[]; error: "t3_discovery" | null } {
    const found = options.discover();
    const t3List = found.ok ? found.projects : [];
    const roots = new Set(t3List.map(({ root }) => root));
    return { projects: [...t3List, ...manualProjects().filter(({ root }) => !roots.has(root))], error: found.ok ? null : found.reason };
  }

  const canonical = (root: string) => {
    try {
      return realpathSync(root);
    } catch {
      return null;
    }
  };

  const allowed = (root: string, config: WishesConfig) =>
    isAbsolute(root) && !root.split("/").includes(".t3") && !config.exclude_roots.includes(root);

  // Checked right before every read/write: still the real folder it was registered as, '.git'-free, and confined inside configured roots.
  const writable = (root: string) =>
    !hasGitPathSegment(root) && canonical(root) === root && isPlainPath(root, "dir") && options.manual.admits(root);

  function writeInboxEntries(root: string, entries: readonly InboxEntry[]): boolean {
    if (entries.length === 0) return false;
    const ctx = resolveProject(root);
    if (!ctx || ctx.map.configError || !ctx.map.inbox.valid || !ctx.map.inbox.absPath || ctx.map.inbox.readOnly) return false;
    const canonicalRoot = canonicalizePath(root, homeDir);
    if (isInboxFileMode(ctx.map.inbox)) {
      if (inspectPathSegments(canonicalRoot, ctx.map.inbox.path) !== "ok") return false;
      let absPath: string;
      try {
        absPath = resolveSafePath(ctx.map.inbox.absPath, canonicalRoot, ctx.allowed, homeDir);
      } catch {
        return false;
      }
      if (absPath !== ctx.map.inbox.absPath) return false;
      if (isInsidePaDir(ctx.map.inbox.path)) {
        const paDir = ensurePersonalAssistantDir(canonicalRoot, ctx.projectId, ctx.allowed, homeDir);
        const probeTemp = atomicTempName();
        ensureDirGitIgnored(absPath, probeTemp, paDir);
        mkdirSync(ownDir(dirname(absPath)), { recursive: true, mode: 0o700 });
        assertGitIgnored(absPath);
      } else {
        const isAllowed = (rel: string) => (registry ? registry.isFileWriteAllowed(ctx.projectId, rel) : true);
        if (!ctx.map.inbox.path.startsWith(`${WISHES_DIR}/`)) {
          const decision = classifyListWrite(ctx.map.inbox, isAllowed);
          if (!decision.writable) return false;
        }
        const parent = ownDir(dirname(absPath));
        mkdirSync(parent, { recursive: true });
        if (ctx.map.inbox.path.startsWith(`${WISHES_DIR}/`)) excludeFromGit(root, WISHES_DIR);
      }
      const formatted = entries.map((e) => formatCacheEntry(e)).join("");
      const fd = openSync(absPath, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, formatted, undefined, "utf8");
      } finally {
        closeSync(fd);
      }
      return true;
    }
    appendInboxDirEntries(root, ctx.projectId, ctx.map.inbox.path, ctx.allowed, entries, homeDir);
    return true;
  }

  async function captureThread(root: string, row: T3ThreadRow, since: string): Promise<number> {
    const seen = readSeen(row.threadId);
    if (seen?.updatedAt === row.updatedAt) return 0;
    const shown = await t3.showThread(row.threadId, SHOW_MESSAGES);
    const users = shown.messages.filter((m) => m.role === "user" && m.text.trim());
    const last = shown.messages.findLast((m) => m.role === "assistant" && m.text.trim());
    const completed = shown.thread.status === "completed" || row.status === "completed";
    const final = completed && last ? hash(last.text) : null;
    const at = new Date(now()).toISOString();
    const added: InboxEntry[] = [];
    if (seen) {
      const knownHashes = new Set(seen.hashes);
      for (const message of users) if (!knownHashes.has(hash(message.text))) added.push(makeInboxEntry("user", row, message.text, at));
    } else if (row.createdAt > since) {
      for (const message of users) added.push(makeInboxEntry("user", row, message.text, at));
    } else if (row.updatedAt > since) {
      // An older thread active again: without message timestamps only its newest request is surely new.
      const newest = users.at(-1);
      if (newest) added.push(makeInboxEntry("user", row, newest.text, at));
    }
    if (final && last && final !== seen?.final && (seen || row.updatedAt > since)) {
      added.push(makeInboxEntry("final", row, last.text, at));
    }
    const hashes = [...new Set([...(seen?.hashes ?? []), ...users.map((m) => hash(m.text))])].slice(-SEEN_MAX);
    if (added.length > 0 && options.config().enabled) {
      if (!writable(root)) return 0;
      if (!writeInboxEntries(root, added)) return 0;
    }
    setKv(db, seenKey(row.threadId), JSON.stringify({ updatedAt: row.updatedAt, hashes, final: final ?? seen?.final ?? null }));
    return added.length;
  }

  // Appends new user messages and final answers to the project's mapped inbox without a model call.
  async function capture(): Promise<number> {
    if (!options.config().enabled) return 0;
    const since = enabledAt();
    const discovery = discover();
    if (discovery.error) log("chat_wishes.discovery");
    let count = 0;
    for (const { projectId, root } of discovery.projects) {
      if (projectId.startsWith(MANUAL_PREFIX) || !allowed(root, options.config()) || !writable(root)) continue;
      let rows: T3ThreadRow[];
      try {
        rows = await t3.listThreads(projectId);
      } catch {
        log("chat_wishes.list");
        continue;
      }
      for (const row of rows) {
        if (row.projectId !== projectId || row.threadId.startsWith("thread:delegated-task:")) continue;
        try {
          if (await captureThread(root, row, since) > 0) count++;
        } catch {
          log("chat_wishes.capture");
        }
      }
    }
    return count;
  }

  function keepLegacyHistory(dir: string, wishes: string): void {
    const history = ownDir(join(dir, HISTORY_DIR));
    atomicWrite(join(history, `wishes-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.md`), wishes);
    // Prune only PA-generated ISO-timestamp backups, never user-maintained files.
    const files = readdirSync(history).filter((name) => LEGACY_BACKUP_NAME.test(name)).sort();
    for (const name of files.slice(0, Math.max(0, files.length - HISTORY_KEEP))) rmSync(join(history, name), { force: true });
  }

  function storedMerge(root: string): StoredMerge {
    const stored = getKv(db, mergeKey(root));
    if (stored) {
      try {
        const parsed = StoredMergeSchema.safeParse(JSON.parse(stored));
        if (parsed.success) return parsed.data;
      } catch {
        // Ignore invalid status from disk and keep the legacy attempt time.
      }
    }
    const legacy = getKv(db, foldKey(root));
    return {
      lastAttemptAt: legacy ? isoAt(Number(legacy)) : null, lastSuccessAt: null,
      result: null, reason: null, consecutiveFailures: 0,
      lastFailure: null,
    };
  }

  const saveMerge = db.transaction((root: string, status: StoredMerge) => {
    const text = JSON.stringify(status);
    if (getKv(db, mergeKey(root)) !== text) setKv(db, mergeKey(root), text);
    const key = foldKey(root);
    if (status.lastAttemptAt !== null) {
      const time = String(Date.parse(status.lastAttemptAt));
      if (getKv(db, key) !== time) setKv(db, key, time);
    }
  });

  const folds = new Map<string, Promise<void>>();
  // Each open editor holds its own lease, so one editor finishing never resumes extraction under another.
  type Lease = { until: number; snapshotted: boolean };
  const edits = new Map<string, Map<string, Lease>>();
  const live = (lease: Lease | undefined): lease is Lease => lease !== undefined && lease.until > now();
  const heldBack = new Set<string>();
  const requested = new Set<string>();
  const stale = new Set<string>();
  const editStarts = new Map<string, number>();
  const editing = (root: string) => [...(edits.get(root)?.values() ?? [])].some(live);

  // Extracts structured wishes and to-dos from new inbox entries under a single per-project adopt-to-apply lock.
  async function foldProject(root: string): Promise<void> {
    const manual = requested.delete(root);
    const config = options.config();
    if (!config.enabled || !known(root) || editing(root)) return;
    // §6: meetings first — yield without acquiring the project lock while a meeting is actively synthesizing.
    if (!manual && options.yieldForMeeting?.()) return;
    const ctx = resolveProject(root);
    if (!ctx || ctx.map.configError || ctx.map.inbox.readOnly) return;
    const writer = getWriter(root, ctx);

    await writer.locks.withProject(ctx.projectId, async () => {
      const at = now();
      let attempt: StoredMerge | undefined;
      const finish = (previous: StoredMerge, result: NonNullable<StoredMerge["result"]>, reason: StoredMerge["reason"]) => {
        requested.delete(root);
        const failed = result === "conflict" || result === "rejected" || result === "failed";
        saveMerge(root, {
          ...previous, result, reason, lastAttemptAt: isoAt(at),
          consecutiveFailures: result === "folded" ? 0 : previous.consecutiveFailures + Number(failed),
          lastSuccessAt: result === "folded" ? isoAt(now()) : previous.lastSuccessAt,
          lastFailure: result === "folded" ? null : failed ? `${result}:${reason}` : previous.lastFailure,
        });
        if (failed) log(`chat_wishes.fold.${reason}`);
      };

      try {
        const canonicalRoot = canonicalizePath(root, homeDir);
        // Sync any unindexed JSONL events into SQLite (and inbox_ack) first to recover cleanly from mid-fold crashes.
        syncProjectLogToIndex(db, ctx.projectId, canonicalRoot, ctx.allowed, homeDir, at);
        const pending = readPendingInboxEntries(db, ctx.projectId, ctx.map.inbox, canonicalRoot, ctx.allowed, homeDir);
        if (pending.unreadable) {
          finish(storedMerge(root), "failed", "io");
          return;
        }
        const status = storedMerge(root);
        if (pending.entries.length === 0) {
          if (status.consecutiveFailures > 0) {
            saveMerge(root, { ...status, result: "skipped", reason: "empty", consecutiveFailures: 0, lastFailure: null });
          }
          return;
        }
        const times = { mtime: pending.mtimeMs, oldest: pending.oldestAt };
        if (!manual && at < nextFoldAt(status, times, providers.untrustedReadyAt(), config)) return;
        // §6: one global daily cap (meetings first).
        if (!manual && dailyCapReached(at)) return;

        attempt = status;
        heldBack.delete(root);
        const startedEdits = editStarts.get(root) ?? 0;
        const preAckedIds = pending.isFile ? getAckedEntryIds(db, ctx.projectId, true) : new Set<string>();

        // Step 1: silent adoption of all writable mapped files (to-dos and wishes) under the lock.
        const knownIds = writer.adoptProjectFilesUnlocked(ctx.projectId, canonicalRoot, ctx.map, ctx.allowed);

        // Step 2: select a capped batch of pending inbox entries in source order.
        const batch = selectInboxBatch(pending.entries, BATCH_MAX_CHARS, BATCH_MAX_ENTRIES);
        if (batch.length === 0) return;

        // Step 3: build the fixed-budget project digest.
        const digest = buildProjectDigest({
          projectId: ctx.projectId,
          projectName: ctx.name,
          effectiveMap: ctx.map,
          registry: registry ?? { isFileWriteAllowed: () => true },
        });

        // Step 4: structured extraction call (no tools).
        let extracted: z.infer<typeof ThreadExtractionSchema>;
        try {
          const prompt = buildThreadExtractionPrompt(digest.text, batch);
          ({ data: extracted } = await providers.complete("synthesis", prompt, ThreadExtractionSchema, FOLD_DEADLINE_MS, "automation:chatWishes"));
        } catch (error) {
          if (error instanceof ProviderError) {
            if (error.kind === "cooldown") return void requested.delete(root);
            if (error.kind === "timeout") return finish(status, "failed", "timeout");
          }
          return finish(status, "failed", "provider");
        }

        const current = options.config();
        if (!current.enabled || !known(root)) return finish(status, "skipped", "disabled");

        // Editing started while the model ran: hold back so the batch stays pending until editing ends.
        if (editing(root) || (editStarts.get(root) ?? 0) !== startedEdits) {
          if (editing(root)) heldBack.add(root);
          return;
        }

        // Revalidate live map, confinement, and inbox ownership after the provider await.
        const liveCtx = resolveProject(root);
        if (
          !liveCtx ||
          liveCtx.map.configError ||
          liveCtx.map.revision !== ctx.map.revision ||
          !liveCtx.map.inbox.valid ||
          liveCtx.map.inbox.readOnly ||
          !liveCtx.map.inbox.absPath
        ) {
          finish(status, "conflict", "conflict");
          return;
        }
        const assertInboxSafe = () => {
          if (inspectPathSegments(canonicalRoot, liveCtx.map.inbox.path) !== "ok") {
            throw new PathSafetyError("Inbox path is a symlink or invalid");
          }
          const safe = resolveSafePath(liveCtx.map.inbox.absPath!, canonicalRoot, liveCtx.allowed, homeDir);
          if (safe !== liveCtx.map.inbox.absPath) throw new PathSafetyError("Inbox path is redirected");
          if (isInsidePaDir(liveCtx.map.inbox.path)) assertGitIgnored(safe);
        };
        if (pending.isFile) {
          assertInboxSafe();
          const liveCache = readText(liveCtx.map.inbox.absPath);
          if (liveCache === undefined || !verifyPendingCacheBatch(liveCache, preAckedIds, batch)) {
            finish(status, "conflict", "conflict");
            return;
          }
        }

        // Step 5: validate quotes, ordering timestamps, IDs, and local refs in code.
        const validated = validateAndConvertThreadExtraction({
          db,
          projectId: ctx.projectId,
          entries: batch,
          extraction: extracted,
          lookup: digest.lookup,
          knownIds,
        });

        // Step 6: log pre-store rejections and store-then-apply each validated source batch.
        if (validated.rejected.length > 0) {
          writer.logSkippedEventsUnlocked({
            projectId: ctx.projectId,
            canonicalRoot,
            allowedRoots: liveCtx.allowed,
            events: validated.rejected.map((r) => ({
              source: r.entry
                ? { kind: "thread", threadId: r.entry.threadId, inboxEntryId: r.entry.entryId, title: r.entry.title, link: r.entry.link, occurredAt: r.entry.occurredAt }
                : { kind: "thread", threadId: "unknown", occurredAt: new Date(now()).toISOString() },
              itemId: r.itemId,
              kind: r.kind,
              file: r.file,
              reason: r.reason,
            })),
          });
        }

        let anyDeferred = false;
        for (const sourceBatch of validated.batches) {
          const applied = writer.storeAndApplyUnlocked({
            projectId: ctx.projectId,
            canonicalRoot,
            effectiveMap: liveCtx.map,
            allowedRoots: liveCtx.allowed,
            source: sourceBatch.source,
            items: sourceBatch.items,
            adopt: false,
          });
          if (applied.results.some((r) => r.status === "deferred")) anyDeferred = true;
        }

        // Step 7: acknowledge processed inbox entries immediately after storing (so a trim conflict or crash never re-extracts them).
        const batchIds = batch.map((e) => e.entryId);
        let preTrimCounts: Map<string, number> | undefined;
        let canTrimFileInbox = false;
        if (pending.isFile) {
          const isExternalFile = !isInsidePaDir(liveCtx.map.inbox.path) && !liveCtx.map.inbox.path.startsWith(`${WISHES_DIR}/`);
          const isAllowed = (rel: string) => (registry ? registry.isFileWriteAllowed(ctx.projectId, rel) : true);
          canTrimFileInbox = !isExternalFile || classifyListWrite(liveCtx.map.inbox, isAllowed).writable;
          if (canTrimFileInbox) {
            const liveCacheText = readText(liveCtx.map.inbox.absPath) ?? "";
            const baseCounts = cacheBaseHashCounts(parseCacheEntries(liveCacheText));
            preTrimCounts = new Map(
              batchIds.map((id) => [id, baseCounts.get(parseOrdinalId(id).base) ?? 1]),
            );
          }
        }
        ackInboxEntries(db, ctx.projectId, batchIds, now(), preTrimCounts);
        if (pending.isFile && canTrimFileInbox) {
          const nextAcked = getAckedEntryIds(db, ctx.projectId, true);
          const trimRes = trimAckedCachePrefix(liveCtx.map.inbox.absPath, nextAcked, batch, {
            beforeWrite: isInsidePaDir(liveCtx.map.inbox.path) ? assertGitIgnored : undefined,
            validate: assertInboxSafe,
          });
          if (!trimRes.ok) {
            finish(status, "conflict", "conflict");
            return;
          }
          markInboxEntriesTrimmed(db, ctx.projectId, trimRes.trimmedIds, now(), trimRes.remainingCounts);
        }
        if (anyDeferred) heldBack.add(root);
        finish(status, "folded", null);
      } catch (error) {
        if (!attempt) {
          log("chat_wishes.fold.io");
        } else if (error instanceof WriteConflictError) {
          finish(attempt, "conflict", "conflict");
        } else {
          finish(attempt, "failed", "io");
        }
      }
    });
  }

  function runFold(root: string): Promise<void> {
    const inFlight = folds.get(root);
    if (inFlight) return inFlight;
    const work = Promise.resolve().then(() => foldProject(root))
      .catch(() => log("chat_wishes.fold.io")).finally(() => {
        folds.delete(root);
        stale.delete(root);
        if (requested.has(root)) void runFold(root);
      });
    folds.set(root, work);
    return work;
  }

  async function fold(): Promise<void> {
    if (!options.config().enabled) return;
    const roots = new Set(discover().projects.map(({ root }) => root));
    for (const root of roots) {
      if (allowed(root, options.config())) await runFold(root);
    }
  }

  // A listed project whose folder is still the real directory it was registered as, so a symlink put in its place is refused.
  function known(root: string): boolean {
    return allowed(root, options.config()) && discover().projects.some((item) => item.root === root) && writable(root);
  }

  function requestFold(root: string): "accepted" | "disabled" | "unknown_root" | "cooldown" | "editing" {
    const config = options.config();
    if (!config.enabled) return "disabled";
    if (!known(root)) return "unknown_root";
    if (editing(root)) return "editing";
    if (providers.untrustedReadyAt() > now()) return "cooldown";
    const running = stale.has(root) ? folds.get(root) : undefined;
    if (running) {
      void running.then(() => { requested.add(root); void runFold(root); });
      return "accepted";
    }
    requested.add(root);
    void runFold(root);
    return "accepted";
  }

  const parsedLists = new Map<string, { stamp: string; model: WishesModel; revision: string }>();
  function readList(path: string): WishList {
    let updatedAt: string | null = null;
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        parsedLists.delete(path);
        return { state: stat ? "unreadable" : "missing", updatedAt: stat ? isoAt(stat.mtimeMs) : null, revision: null, ...emptyWishes() };
      }
      updatedAt = isoAt(stat.mtimeMs);
      const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}:${stat.size}`;
      let parsed = parsedLists.get(path);
      if (parsed?.stamp !== stamp) {
        const markdown = readText(path);
        if (markdown === undefined) return { state: "missing", updatedAt: null, revision: null, ...emptyWishes() };
        parsed = { stamp, model: parseWishes(markdown), revision: hash(markdown) };
        parsedLists.set(path, parsed);
      }
      return { state: "ready", updatedAt, revision: parsed.revision, ...parsed.model };
    } catch {
      parsedLists.delete(path);
      return { state: "unreadable", updatedAt, revision: null, ...emptyWishes() };
    }
  }

  // Merges applied meeting/thread activity sources into parsed wishes without mutating the cached list.
  function enrichWishSources(projectId: string, list: WishList): WishList {
    const rows = db
      .query<{ item_id: string; payload_json: string }, [string]>(
        `SELECT a.item_id, a.payload_json FROM activity_events a
         WHERE a.project_id = ? AND a.type = 'applied'
           AND a.item_kind IN ('wish.add', 'wish.status', 'wish.detail')
           AND a.source_kind IN ('meeting', 'thread')
           AND NOT EXISTS (
             SELECT 1 FROM activity_events u
             WHERE u.project_id = a.project_id AND u.type = 'undone'
               AND u.stored_event_id = a.stored_event_id AND u.item_id = a.item_id
               AND (u.item_kind IS NULL OR u.item_kind = a.item_kind)
               AND (a.item_kind != 'wish.detail' OR u.text IS NULL OR u.text = a.text)
           )
         ORDER BY a.ts ASC, a.rowid ASC`,
      )
      .all(projectId);
    if (rows.length === 0) return list;
    const byItem = new Map<string, Source[]>();
    for (const row of rows) {
      try {
        const parsed = AppliedEventSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success) continue;
        const src = parsed.data.source;
        const entry: Source | null =
          src.kind === "meeting"
            ? { threadId: `meeting:${src.noteId}`, title: src.title ?? null, link: `pa-meeting://${src.noteId}` }
            : src.kind === "thread"
              ? { threadId: src.threadId, title: src.title ?? null, link: src.link ?? null }
              : null;
        if (!entry) continue;
        const arr = byItem.get(row.item_id) ?? [];
        const key = entry.link ?? entry.threadId;
        if (!arr.some((s) => (s.link ?? s.threadId) === key)) {
          arr.push(entry);
          byItem.set(row.item_id, arr);
        }
      } catch {
        // Ignore malformed activity payloads.
      }
    }
    if (byItem.size === 0) return list;
    let changed = false;
    const sections = list.sections.map((section) => {
      let secChanged = false;
      const wishes = section.wishes.map((wish) => {
        const extra = [wish.id, ...(wish.mergedIds ?? [])].flatMap(id => byItem.get(id) ?? []);
        if (!extra || extra.length === 0) return wish;
        const existing = wish.sources ?? (wish.source ? [wish.source] : []);
        const merged = [...existing];
        const keys = new Set(merged.map((s) => s.link ?? s.threadId));
        let added = false;
        for (const src of extra) {
          const key = src.link ?? src.threadId;
          if (!keys.has(key)) {
            keys.add(key);
            merged.push(src);
            added = true;
          }
        }
        if (!added) return wish;
        secChanged = true;
        changed = true;
        return { ...wish, source: wish.source ?? merged[0] ?? null, sources: merged };
      });
      return secChanged ? { ...section, wishes } : section;
    });
    return changed ? { ...list, sections } : list;
  }

  function markDerivedWishes(projectId: string, list: WishList): WishList {
    const derived = listDerivedItems(db, projectId);
    const userAdded = listUserAddedItems(db, projectId);
    // A marker id pasted onto a second line is the user's copy, so neither line is marked.
    const markerIds = list.sections.flatMap((section) => section.wishes.flatMap((wish) => (wish.markerId ? [wish.markerId] : [])));
    const copied = new Set(markerIds.filter((id, index) => markerIds.indexOf(id) !== index));
    const sections = list.sections.map((section) => ({
      ...section,
      wishes: section.wishes.map((wish) => {
        const { markerId, markerOnHeadline, ...rest } = wish;
        const from = markerId && copied.has(markerId) ? null : derivedWishFrom(derived, wish.id, wish);
        // Only a wish whose own marker names it alone can carry a snooze.
        const own = markerId && markerOnHeadline && !wish.sheetOnly && !copied.has(markerId) ? { snoozable: true } : {};
        const origin = markerId && copied.has(markerId) ? null : itemOrigin(derived, userAdded, wish.id);
        return { ...rest, ...own, ...(!markerId && !wish.sheetOnly ? { canMarkWaiting: true } : {}), ...(from ? { derivedFrom: from } : {}), ...(origin ? { origin } : {}) };
      }),
    }));
    return { ...list, sections };
  }

  type ScannedLinkedTodo = LinkedTodoSummary & { wishIds: string[] };

  function scanProjectLinkedTodos(projectId: string, map: EffectiveMap): ScannedLinkedTodo[] {
    const out: ScannedLinkedTodo[] = [];
    const seenAbs = new Set<string>();
    const isAllowed = (rel: string) => (registry ? registry.isFileWriteAllowed(projectId, rel) : true);
    for (const entry of [map.todo_target, ...map.todos]) {
      const decision = classifyListWrite(entry, isAllowed);
      if (!decision.readable || !decision.absPath || seenAbs.has(decision.absPath)) continue;
      seenAbs.add(decision.absPath);
      try {
        const file = readTodos(decision.absPath);
        if (!file) continue;
        const { tasks } = parseTodoLines(file.text, "Todos file");
        const markerCounts = new Map<string, number>();
        for (const { marker } of tasks) {
          if (marker?.id) markerCounts.set(marker.id, (markerCounts.get(marker.id) ?? 0) + 1);
        }
        for (const task of tasks) {
          const wishIds = task.marker?.wishIds ?? [];
          if (wishIds.length === 0) continue;
          const markerId = task.marker?.id ?? null;
          const id = markerId && markerCounts.get(markerId) === 1 ? markerId : `${task.line}:${task.text}`;
          out.push({
            id,
            text: task.text,
            status: task.status,
            note: task.note,
            projectId,
            file: entry.path,
            coverage: task.marker?.wishCoverage ?? "full",
            wishIds,
          });
        }
      } catch {
        // Unreadable or oversized to-do files never block chat-wishes snapshots.
      }
    }
    return out;
  }

  function loadManualWishOverrides(projectId: string, wishIds: readonly string[]): Map<string, { tsMs: number; status: string }> {
    const overrides = new Map<string, { tsMs: number; status: string }>();
    if (wishIds.length === 0) return overrides;
    const placeholders = wishIds.map(() => "?").join(", ");
    const rows = db
      .query<{ item_id: string; ts: string; payload_json: string }, string[]>(
        `SELECT a.item_id, a.ts, a.payload_json FROM activity_events a
         WHERE a.project_id = ? AND a.type = 'applied' AND a.source_kind = 'app' AND a.item_kind = 'wish.set'
           AND a.item_id IN (${placeholders})
         ORDER BY a.ts DESC, a.rowid DESC`,
      )
      .all(projectId, ...wishIds);
    for (const row of rows) {
      if (overrides.has(row.item_id)) continue;
      try {
        const parsed = AppliedEventSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success || !parsed.data.status) continue;
        const tsMs = Date.parse(parsed.data.source.occurredAt || row.ts);
        if (!Number.isFinite(tsMs)) continue;
        const normalized = parsed.data.status === "reopened" ? "open" : parsed.data.status;
        overrides.set(row.item_id, { tsMs, status: normalized });
      } catch {
        // Skip malformed payloads.
      }
    }
    return overrides;
  }

  function loadTodoStatusTimestamps(projectIds: readonly string[], todoIds: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (projectIds.length === 0 || todoIds.length === 0) return out;
    const pPlaceholders = projectIds.map(() => "?").join(", ");
    const tPlaceholders = todoIds.map(() => "?").join(", ");
    const rows = db
      .query<{ project_id: string; item_id: string; last_status_ts: string | null }, string[]>(
        `SELECT project_id, item_id, last_status_ts FROM item_index
         WHERE project_id IN (${pPlaceholders}) AND item_id IN (${tPlaceholders}) AND last_status_ts IS NOT NULL`,
      )
      .all(...projectIds, ...todoIds);
    for (const row of rows) {
      if (!row.last_status_ts) continue;
      const ms = Date.parse(row.last_status_ts);
      if (Number.isFinite(ms)) out.set(`${row.project_id}\0${row.item_id}`, ms);
    }
    return out;
  }

  function enrichWishRollup(
    projectId: string,
    list: WishList,
    scopeProjectIds: readonly string[],
    scannedTodos: readonly ScannedLinkedTodo[],
  ): WishList {
    if (scannedTodos.length === 0) return list;
    const aliases = wishAliases(list.sections.flatMap(s => s.wishes));
    const byWishId = new Map<string, LinkedTodoSummary[]>();
    const seenPerWish = new Map<string, Set<string>>();
    for (const todo of scannedTodos) {
      const { wishIds, ...summary } = todo;
      const dedupeKey = `${summary.projectId}\0${summary.file}\0${summary.id}`;
      for (const raw of wishIds) {
        const wishId = aliases.get(raw) ?? raw;
        let seen = seenPerWish.get(wishId);
        if (!seen) {
          seen = new Set<string>();
          seenPerWish.set(wishId, seen);
        }
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const bucket = byWishId.get(wishId) ?? [];
        bucket.push(summary);
        byWishId.set(wishId, bucket);
      }
    }

    const linkedWishIds: string[] = [];
    const linkedTodoIds = new Set<string>();
    for (const section of list.sections) {
      for (const wish of section.wishes) {
        const linked = byWishId.get(wish.id);
        if (linked && linked.length > 0) {
          linkedWishIds.push(wish.id);
          for (const t of linked) linkedTodoIds.add(t.id);
        }
      }
    }
    if (linkedWishIds.length === 0) return list;

    const manualOverrides = loadManualWishOverrides(projectId, linkedWishIds);
    const todoStatusTs = loadTodoStatusTimestamps(scopeProjectIds, [...linkedTodoIds]);
    const totalCounts = emptyWishes().counts;
    const sections = list.sections.map((section) => {
      const secCounts = emptyWishes().counts;
      const wishes = section.wishes.map((wish) => {
        const linkedTodos = byWishId.get(wish.id) ?? [];
        const derivedStatus = computeDerivedWishStatus(linkedTodos);
        let hasManualOverride = false;
        if (derivedStatus !== null) {
          const override = manualOverrides.get(wish.id);
          if (override && override.status === wish.status) {
            let maxTodoTs = -Infinity;
            for (const todo of linkedTodos) {
              // A parked to-do counts toward no rollup, so parking it can't outdate a manual status either.
              if (todo.status === "parked") continue;
              const ts = todoStatusTs.get(`${todo.projectId}\0${todo.id}`);
              if (ts !== undefined && ts > maxTodoTs) maxTodoTs = ts;
            }
            hasManualOverride = override.tsMs > maxTodoTs;
          }
        }
        const effectiveStatus = computeEffectiveWishStatus(wish.status, derivedStatus, hasManualOverride);
        if (wish.status !== "none") {
          secCounts[effectiveStatus]++;
          totalCounts[effectiveStatus]++;
        }
        return linkedTodos.length > 0 ? { ...wish, linkedTodos, derivedStatus, effectiveStatus } : wish;
      });
      return { ...section, wishes, counts: secCounts };
    });
    return { ...list, sections, counts: totalCounts };
  }

  function inspectProject(
    project: WishesProject,
    config: WishesConfig,
    observed: number,
    added: boolean,
    opts?: {
      forceInclude?: boolean;
      entry?: RegistryEntry;
      todosForScope?: (projectId: string, map: EffectiveMap) => { scopeIds: string[]; todos: ScannedLinkedTodo[] };
    },
  ): ChatWishesProject | undefined {
    const { root } = project;
    if (!isAbsolute(root)) return;
    const entry = opts?.entry ?? (registry ? registry.list().find((item) => sameRoot(item.root, root)) : undefined);
    const treeFields = entry
      ? { registryId: entry.id, parentId: entry.parent, parentOverride: entry.parentOverride }
      : {};
    if (!writable(root)) {
      if (!added && !opts?.forceInclude) return;
      const stored = storedMerge(root);
      const { lastFailure: _lastFailure, ...status } = stored;
      return {
        ...project, ...treeFields, manual: added, editing: editing(root), eligible: false,
        list: { state: "unreadable", updatedAt: null, revision: null, path: null, ...emptyWishes() },
        cache: { pending: 0, oldestAt: null }, merge: { ...status, running: folds.has(root), nextEligibleAt: null },
        health: "problem", healthReason: "unreadable",
      };
    }
    const ctx = resolveProject(root, project.name, false);
    if (!ctx) return;
    const wishesAbs = ctx.map.wishes.valid ? ctx.map.wishes.absPath : null;
    const rawList: WishList = wishesAbs
      ? readList(wishesAbs)
      : { state: "unreadable", updatedAt: null, revision: null, ...emptyWishes() };
    let list = rawList.state === "ready" ? markDerivedWishes(ctx.projectId, enrichWishSources(ctx.projectId, rawList)) : rawList;
    if (list.state === "ready") {
      const scope = opts?.todosForScope
        ? opts.todosForScope(ctx.projectId, ctx.map)
        : { scopeIds: [ctx.projectId], todos: scanProjectLinkedTodos(ctx.projectId, ctx.map) };
      list = enrichWishRollup(ctx.projectId, list, scope.scopeIds, scope.todos);
    }

    const canonicalRoot = canonicalizePath(root, homeDir);
    const pending = readPendingInboxEntries(db, ctx.projectId, ctx.map.inbox, canonicalRoot, ctx.allowed, homeDir);
    if (list.state === "missing" && !pending.hasData && !pending.unreadable && !added && !opts?.forceInclude) return;

    const eligible = config.enabled && allowed(root, config);
    const stored = storedMerge(root);
    const { lastFailure, ...status } = stored;
    const interval = intervalMs(config);
    const running = folds.has(root);
    const oldestAt = isoAt(pending.oldestAt);
    const nextEligibleAt = eligible && pending.entries.length > 0 && !running
      ? isoAt(nextFoldAt(status, { mtime: pending.mtimeMs, oldest: pending.oldestAt }, providers.untrustedReadyAt(), config)) : null;
    let healthReason = null;
    if (!running) {
      if (list.state === "unreadable") healthReason = "unreadable";
      else if (pending.unreadable) healthReason = "failed:io";
      else if (status.consecutiveFailures >= PAUSE_AFTER_FAILURES) healthReason = lastFailure ? `${lastFailure}:paused` : "paused";
      else if (status.consecutiveFailures >= 2) healthReason = lastFailure;
      if (!healthReason && eligible && pending.entries.length > 0 && observed - (oldestAt ? pending.oldestAt : pending.mtimeMs) >= 2 * interval) {
        healthReason = "overdue";
      }
    }
    const health = running ? "merging" : healthReason ? "problem" : eligible && pending.entries.length > 0 ? "queued" : "ok";
    return {
      ...project, ...treeFields, manual: added, editing: editing(root), eligible, list: { ...list, path: wishesAbs },
      cache: { pending: pending.entries.length, oldestAt },
      merge: { ...status, running, nextEligibleAt }, health, healthReason,
    };
  }

  function snapshot(): ChatWishesResponse {
    const config = options.config();
    const observed = now();
    const discovery = discover();
    const registryEntries = registry ? registry.list() : [];
    const entryById = new Map(registryEntries.map((item) => [item.id, item]));
    const childrenByParent = new Map<string, string[]>();
    for (const item of registryEntries) {
      if (!item.parent) continue;
      const list = childrenByParent.get(item.parent) ?? [];
      list.push(item.id);
      childrenByParent.set(item.parent, list);
    }
    const scannedByProjectId = new Map<string, ScannedLinkedTodo[]>();
    const todosForProject = (projectId: string, fallbackMap?: EffectiveMap): ScannedLinkedTodo[] => {
      const cached = scannedByProjectId.get(projectId);
      if (cached) return cached;
      const map = fallbackMap ?? (registry ? registry.effectiveMap(projectId) : null);
      const scanned = map ? scanProjectLinkedTodos(projectId, map) : [];
      scannedByProjectId.set(projectId, scanned);
      return scanned;
    };
    const todosForScope = (projectId: string, map: EffectiveMap): { scopeIds: string[]; todos: ScannedLinkedTodo[] } => {
      const scopeIds: string[] = [projectId];
      const visited = new Set<string>([projectId]);
      const queue: string[] = [projectId];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const childId of childrenByParent.get(current) ?? []) {
          if (!visited.has(childId)) {
            visited.add(childId);
            scopeIds.push(childId);
            queue.push(childId);
          }
        }
      }
      const todos: ScannedLinkedTodo[] = [];
      for (const id of scopeIds) {
        todos.push(...todosForProject(id, id === projectId ? map : undefined));
      }
      return { scopeIds, todos };
    };
    const findEntry = (root: string) => registryEntries.find((item) => sameRoot(item.root, root));
    const projects = discovery.projects.flatMap((project) => {
      const view = inspectProject(project, config, observed, project.projectId.startsWith(MANUAL_PREFIX), {
        entry: findEntry(project.root),
        todosForScope,
      });
      return view ? [view] : [];
    });
    // Include registered ancestors of visible projects so parent nodes appear even without their own wishes.md.
    if (registryEntries.length > 0) {
      const includedIds = new Set(projects.flatMap((p) => (p.registryId ? [p.registryId] : [])));
      const queue = [...projects];
      while (queue.length > 0) {
        const current = queue.shift()!;
        let parentId = current.parentId ?? null;
        const visited = new Set<string>();
        while (parentId && !visited.has(parentId)) {
          visited.add(parentId);
          if (includedIds.has(parentId)) break;
          const ancestor = entryById.get(parentId);
          if (!ancestor) break;
          includedIds.add(parentId);
          const ancestorProject: WishesProject = {
            projectId: ancestor.t3ProjectId ?? `${MANUAL_PREFIX}${hash(ancestor.root)}`,
            name: ancestor.name,
            root: ancestor.root,
          };
          const view = inspectProject(ancestorProject, config, observed, ancestor.wishes, {
            forceInclude: true,
            entry: ancestor,
            todosForScope,
          });
          if (view) {
            projects.push(view);
            queue.push(view);
          }
          parentId = ancestor.parent;
        }
      }
    }
    return {
      version: 1, enabled: config.enabled, intervalMin: config.fold_interval_min,
      observedAt: new Date(observed).toISOString(), discoveryError: discovery.error,
      syncing: running !== null || folds.size > 0, projects,
    };
  }

  let running: Promise<void> | null = null;
  const tick = () => {
    running ??= capture().then(fold).catch(() => log("chat_wishes.tick")).finally(() => {
      running = null;
    });
    return running;
  };

  function start(signal: AbortSignal, intervalMs = 2 * 60_000) {
    void tick();
    const timer = setInterval(() => void tick(), intervalMs);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  // Pausing holds back extraction into the list only; new chat messages keep queueing in the inbox.
  function beginEdit(root: string, session: string): "ok" | "unknown_root" | "exists" {
    if (!known(root)) return "unknown_root";
    const leases = edits.get(root) ?? new Map<string, Lease>();
    for (const [id, lease] of leases) if (!live(lease)) leases.delete(id);
    if (leases.has(session)) return "exists";
    if (folds.has(root)) { heldBack.add(root); stale.add(root); }
    editStarts.set(root, (editStarts.get(root) ?? 0) + 1);
    leases.set(session, { until: now() + EDIT_LEASE_MS, snapshotted: false });
    edits.set(root, leases);
    return "ok";
  }

  function liveLease(root: string, session: string): Lease | null {
    const lease = edits.get(root)?.get(session);
    if (!live(lease)) return null;
    lease.until = now() + EDIT_LEASE_MS;
    return lease;
  }

  function touchEdit(root: string, session: string): "ok" | "not_editing" {
    return known(root) && liveLease(root, session) ? "ok" : "not_editing";
  }

  // "held_back": an extraction overlapped this editing and waits for the user to run it again.
  function endEdit(root: string, session: string): "ok" | "held_back" {
    const leases = edits.get(root);
    if (!leases?.delete(session)) return "ok";
    if ([...leases.values()].some(live)) return "ok";
    edits.delete(root);
    const ctx = resolveProject(root);
    if (ctx && options.writer) void options.writer.sweepProject(ctx.projectId).catch(() => {});
    if (heldBack.delete(root)) return "held_back";
    if (options.config().enabled && known(root)) void runFold(root);
    return "ok";
  }

  // The writable wishes file of a known project, or null when its map or write policy refuses app writes.
  function wishesTarget(root: string) {
    const ctx = resolveProject(root);
    if (!ctx || ctx.map.configError) return null;
    const isAllowed = (rel: string) => (registry ? registry.isFileWriteAllowed(ctx.projectId, rel) : true);
    const decision = classifyListWrite(ctx.map.wishes, isAllowed);
    if (!decision.writable) return null;
    const canonicalRoot = canonicalizePath(root, homeDir);
    if (inspectPathSegments(canonicalRoot, decision.relPath) !== "ok") return null;
    return { ctx, path: decision.absPath, relPath: decision.relPath, policy: decision.policy, canonicalRoot };
  }

  type WishTarget = NonNullable<ReturnType<typeof wishesTarget>>;

  function wishOwner(target: WishTarget) {
    return getWriter(target.canonicalRoot, target.ctx).ownerMatcherFor(target.ctx.projectId, target.relPath);
  }

  function stampWishes(target: WishTarget, text: string, before?: string) {
    return adoptWishesText(text, {
      before,
      existingIds: getProjectKnownIds(db, target.ctx.projectId),
      isIndexedOwner: wishOwner(target),
    }).content;
  }

  function commitWishes(root: string, target: WishTarget, lease: Lease, session: string, existing: string | null,
    before: string, submitted: string, content: string, op?: SheetOperation, override?: { itemId: string; from: string; status: string }): "ok" | "stale" | "unsupported" {
    if (existing === content && !override) return "ok";
    if (Buffer.byteLength(content) > MAX_BYTES) return "unsupported";
    const ts = new Date(now()).toISOString();
    const source = { kind: "app" as const, session, occurredAt: ts };
    const changes = workChanges("wish", before, content, { submitted, op, isIndexedOwner: wishOwner(target) });
    if (override) {
      let row = changes.find(r => r.itemId === override.itemId);
      if (!row) {
        row = { itemId: override.itemId, action: "set", text: parseWishes(before).sections.flatMap(s => s.wishes).find(w => w.id === override.itemId)!.textMd, changes: [] };
        changes.push(row);
      }
      row.status = override.status;
      row.changes.push({ field: "status", before: override.from, after: override.status });
    }
    const events = changes.map((row): ActivityEvent => {
      const base = { v: 1 as const, eventId: randomUUID(), ts, source, itemId: row.itemId, file: target.relPath, text: row.text, changes: row.changes, ...(row.run ? { run: row.run } : {}) };
      if (row.action === "delete") return { ...base, type: "undone", itemKind: "wish", reason: "deleted_by_user" };
      return { ...base, type: "applied", kind: "wish." + row.action, status: row.status === "none" ? undefined : row.status };
    });
    const { canonicalRoot, ctx, relPath } = target;
    let snapshot;
    try {
      if (existing !== null && (before !== existing || submitted !== content)) {
        snapshot = writePreAdoptionSnapshot(canonicalRoot, ctx.projectId, ctx.allowed, relPath, existing, homeDir);
      }
      const result = commitWishesUnsafe(root, target, lease, existing, content, events);
      if (result === "stale" && snapshot?.created) rollbackPreAdoptionSnapshot(snapshot.absPath, canonicalRoot, ctx.allowed, existing!, homeDir);
      return result;
    } catch (error) {
      // Path checks fail before the rename; later errors (indexing) come after the file landed and keep the snapshot.
      if (!(error instanceof PathSafetyError)) throw error;
      if (snapshot?.created) rollbackPreAdoptionSnapshot(snapshot.absPath, canonicalRoot, ctx.allowed, existing!, homeDir);
      return "unsupported";
    }
  }

  function commitWishesUnsafe(root: string, target: NonNullable<ReturnType<typeof wishesTarget>>, lease: Lease, existing: string | null, content: string, events: ActivityEvent[]): "ok" | "stale" {
    const { ctx, path, relPath, canonicalRoot } = target;
    const tempName = atomicTempName();
    const validate = () => {
      if (wishesTarget(root)?.path !== path) throw new PathSafetyError("Wishes path changed while writing");
      if (target.policy === "pa_folder") assertGitIgnored(path);
    };
    const recordAppWishEvents = () => {
      if (events.length === 0) return;
      try {
        appendLogEvents(canonicalRoot, ctx.projectId, ctx.allowed, events, homeDir);
      } catch {
        // Best-effort JSONL append; SQLite index still records the human status/tombstone immediately.
      }
      indexLogEvents(db, ctx.projectId, events, now());
    };

    if (target.policy === "pa_folder") {
      const paDir = ensurePersonalAssistantDir(canonicalRoot, ctx.projectId, ctx.allowed, homeDir);
      ensureDirGitIgnored(path, tempName, paDir);
      if (existing !== null && !lease.snapshotted) {
        try {
          backupToPaHistory(canonicalRoot, ctx.projectId, ctx.allowed, [path], homeDir);
          lease.snapshotted = true;
        } catch {
          log("chat_wishes.history");
        }
      }
      try {
        atomicWrite(path, content, { tempName, expected: existing, validate, beforeWrite: assertGitIgnored });
      } catch (error) {
        if (error instanceof WriteConflictError) return "stale";
        throw error;
      }
      recordAppWishEvents();
      return "ok";
    }
    const dir = ownDir(dirname(path));
    mkdirSync(dir, { recursive: true });
    if (relPath === `${WISHES_DIR}/${WISHES_FILE}`) excludeFromGit(root, WISHES_DIR);
    // Back up custom referenced wishes files into .personal-assistant/history/ BEFORE atomicWrite mutates disk.
    if (existing !== null && !lease.snapshotted && relPath !== `${WISHES_DIR}/${WISHES_FILE}`) {
      try {
        backupToPaHistory(canonicalRoot, ctx.projectId, ctx.allowed, [path], homeDir);
        lease.snapshotted = true;
      } catch {
        log("chat_wishes.history");
      }
    }
    try {
      atomicWrite(path, content, { tempName, expected: existing, validate });
    } catch (error) {
      if (error instanceof WriteConflictError) return "stale";
      throw error;
    }
    try {
      if (existing !== null && !lease.snapshotted && relPath === `${WISHES_DIR}/${WISHES_FILE}`) {
        keepLegacyHistory(dir, existing);
        lease.snapshotted = true;
      }
    } catch {
      log("chat_wishes.history");
    }
    recordAppWishEvents();
    return "ok";
  }

  // Edits need a live lease of their own, so an edit that arrives after its editor ended can't pause extraction again.
  function editWish(root: string, session: string, revision: string | null, edit: WishEdit, onAdded?: (itemId: string) => void): "ok" | "unknown_root" | "not_editing" | "stale" | "unsupported" {
    if (!known(root)) return "unknown_root";
    const lease = liveLease(root, session);
    if (!lease) return "not_editing";
    const target = wishesTarget(root);
    if (!target) return "unsupported";
    const existing = readText(ownFile(target.path)) ?? null;
    if ((existing === null ? null : hash(existing)) !== revision) return "stale";

    const metadata = edit.type === "set" && (edit.waitingOnUser !== undefined || edit.waitingOn !== undefined || edit.snoozedUntil !== undefined || edit.category !== undefined);
    const raw = existing ?? TEMPLATE;
    const wishes = parseWishes(raw).sections.flatMap(s => s.wishes);
    const current = edit.type === "add" ? undefined : wishes.find(w => w.line === edit.line);
    const owned = current?.markerId && wishOwner(target)(current.markerId, current.textMd) !== "other_file"
      && wishes.filter(w => w.markerId === current.markerId).length === 1;
    // An unmarked legacy wish can acquire its first waiting flag via normal adoption.
    // Never use adoption to redirect an existing, ambiguous marker.
    const firstWaiting = edit.type === "set" && (edit.waitingOnUser !== undefined || edit.waitingOn !== undefined)
      && edit.category === undefined && edit.snoozedUntil === undefined && current && !current.markerId && !current.sheetOnly;
    if (metadata && !owned && !firstWaiting) return "unsupported";
    const before = owned ? raw : stampWishes(target, raw);
    let next: string;
    try {
      next = applyWishEdit(before, edit);
    } catch (error) {
      if (error instanceof WishEditError) return error.code;
      throw error;
    }
    const keepsEnding = edit.type === "set_sub" || edit.type === "delete_sub" || metadata;
    const content = keepsEnding || next.endsWith("\n") ? next : `${next}\n`;
    const ids = (text: string) => parseWishes(text).sections.flatMap(s => s.wishes).map(w => w.markerId);
    let saved = edit.type === "add" ? stampWishes(target, content) : content;
    if (edit.type === "add" && edit.category) {
      const prior = ids(before);
      const added = parseWishes(saved).sections.flatMap(s => s.wishes).find(w => w.markerId && !prior.includes(w.markerId));
      if (!added) return "unsupported";
      try {
        saved = applyWishEdit(saved, { type: "set", line: added.line, textMd: added.textMd, category: edit.category });
      } catch (error) {
        if (error instanceof WishEditError) return error.code;
        throw error;
      }
    }
    const targetId = edit.type === "set" ? parseWishes(before).sections.flatMap(s => s.wishes).find(w => w.line === edit.line)?.markerId : null;
    // Text that parses away (e.g. only a status glyph) must not delete or silently drop the item.
    let addedId: string | undefined;
    if (edit.type === "add") {
      const prior = ids(before);
      const added = ids(saved);
      addedId = added.find(id => id && !prior.includes(id)) ?? undefined;
      if (added.length !== prior.length + 1 || !addedId) return "unsupported";
    } else if (targetId && !ids(saved).includes(targetId)) return "unsupported";
    // The chosen status can override a linked rollup even when the Markdown already has that box.
    const status = edit.type === "set" ? edit.status === "reopened" ? "open" : edit.status : undefined;
    const effective = status && status === current?.status && current.markerId && targetId === current.markerId
      ? snapshot().projects.find(p => p.root === root)?.list.sections.flatMap(s => s.wishes).find(w => w.id === current.id)?.effectiveStatus
      : undefined;
    const override = current && status && effective && effective !== status ? { itemId: current.id, from: effective, status } : undefined;
    try {
      const result = commitWishes(root, target, lease, session, existing, before, content, saved, undefined, override);
      if (result === "ok" && addedId) onAdded?.(addedId);
      return result;
    } catch (error) {
      if (error instanceof SheetWriteError) return "unsupported";
      throw error;
    }
  }

  // Replaces the whole wishes file with the app's text under the same lease and revision guard as item edits.
  function writeWishesFile(root: string, session: string, revision: string | null, text: string | SheetOperation):
    | { ok: true; revision: string; text?: string }
    | { ok: false; error: "unknown_root" | "not_editing" | "stale" }
    | { ok: false; error: "unsupported"; reason: SheetRefusal | "not_editable" | "unreadable" } {
    if (!known(root)) return { ok: false, error: "unknown_root" };
    const lease = liveLease(root, session);
    if (!lease) return { ok: false, error: "not_editing" };
    const target = wishesTarget(root);
    if (!target) return { ok: false, error: "unsupported", reason: "not_editable" };
    let file: ReturnType<typeof readTodos>;
    try {
      file = readTodos(ownFile(target.path));
    } catch {
      return { ok: false, error: "unsupported", reason: "unreadable" };
    }
    const existing = file?.text ?? null;
    if ((existing === null ? null : hash(existing)) !== revision) return { ok: false, error: "stale" };
    if (file && !file.editable) return { ok: false, error: "unsupported", reason: "not_editable" };
    try {
      const before = typeof text === "string" ? existing ?? "" : stampWishes(target, existing ?? "");
      const submitted = typeof text !== "string" ? applySheetOperation(before, "wishes", text, (id, run) => canRestoreRun(db, target.ctx.projectId, id, target.relPath, run)) : prepareSheetText(existing, text, (next) => {
        fencedLines(splitLinesPreservingEndings(next), "Wishes file");
        parseWishes(next);
      });
      if (submitted === existing || (typeof text !== "string" && submitted === before)) return { ok: true, revision: hash(existing ?? "") };
      const content = stampWishes(target, submitted, before);
      const result = commitWishes(root, target, lease, session, existing, before, submitted, content, typeof text === "string" ? undefined : text);
      if (result === "unsupported") return { ok: false, error: "unsupported", reason: "not_editable" };
      return result === "ok" ? { ok: true, revision: hash(content), ...(content !== submitted ? { text: content } : {}) } : { ok: false, error: result };
    } catch (error) {
      if (error instanceof SheetWriteError) return { ok: false, error: "unsupported", reason: error.reason };
      if (error instanceof PathSafetyError) return { ok: false, error: "unsupported", reason: "not_editable" };
      throw error;
    }
  }

  // The writable wishes file of a known project as a list cleanup reads it, with the revision a later whole-file write must match.
  function wishesFileForTidy(root: string):
    | { projectId: string; path: string; relPath: string; revision: string; text: string }
    | "unknown_root" | "not_editable" | "missing" | "unreadable" {
    if (!known(root)) return "unknown_root";
    const target = wishesTarget(root);
    if (!target) return "not_editable";
    try {
      const file = readTodos(ownFile(target.path));
      if (!file) return "missing";
      if (!file.editable) return "not_editable";
      return { projectId: target.ctx.projectId, path: target.path, relPath: target.relPath, revision: hash(file.text), text: file.text };
    } catch {
      return "unreadable";
    }
  }

  function addProject(name: string, rawRoot: string): "ok" | "invalid_root" | "exists" {
    if (!isAbsolute(rawRoot)) return "invalid_root";
    const root = canonical(normalize(rawRoot));
    if (!root || !allowed(root, options.config()) || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return "invalid_root";
    if (discover().projects.some((project) => project.root === root || canonical(project.root) === root)) return "exists";
    const label = name.replace(/\s+/g, " ").trim() || basename(root) || root;
    return options.manual.add(label, root);
  }

  function removeProject(root: string): boolean {
    if (!manualProjects().some((project) => project.root === root) || !options.manual.remove(root)) return false;
    edits.delete(root);
    return true;
  }

  return {
    capture,
    fold,
    tick,
    start,
    requestFold,
    snapshot,
    beginEdit,
    touchEdit,
    endEdit,
    editWish,
    writeWishesFile,
    wishesFileForTidy,
    aliasesForProject(projectId: string) {
      const file = registry?.effectiveMap(projectId)?.wishes;
      return file?.valid && file.absPath ? wishAliases(readList(file.absPath).sections.flatMap(s => s.wishes)) : new Map<string, string>();
    },
    addProject,
    removeProject,
    isEditing: editing,
  };
}

export type ChatWishes = ReturnType<typeof createChatWishes>;
