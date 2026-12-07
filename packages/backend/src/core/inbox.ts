import { type Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { canonicalizePath } from "@pa/shared/paths";
import { z } from "zod";
import { ensurePersonalAssistantDir, inspectPathSegments, isInsidePaDir, type ValidatedMapEntry } from "./fileMap";
import {
  assertGitIgnored,
  atomicTempName,
  atomicWrite,
  ensureDirGitIgnored,
  PathSafetyError,
  readRegularFile,
  readText,
  resolveSafePath,
  WriteConflictError,
} from "./safety";

export const ENTRY_MARK = "\n<!-- chat-wishes entry -->\n";
const INBOX_FILE_NAME = /^\d{4}-\d{2}\.jsonl$/;
const DEFAULT_BATCH_MAX_CHARS = 40_000;
const DEFAULT_BATCH_MAX_ENTRIES = 20;

export const InboxEntrySchema = z.object({
  v: z.literal(1),
  entryId: z.string().min(1),
  kind: z.enum(["user", "final"]),
  threadId: z.string().min(1),
  title: z.string(),
  link: z.string().nullable(),
  occurredAt: z.string(),
  text: z.string(),
});

export type InboxEntry = z.infer<typeof InboxEntrySchema> & {
  rawSlice?: string;
  startOffset?: number;
  endOffset?: number;
};

const shortHash = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex").slice(0, 16);

// Parses legacy `.chat-wishes/cache.md` into structured InboxEntry items with exact byte offsets and deterministic IDs.
export function parseCacheEntries(cache: string): InboxEntry[] {
  if (!cache) return [];
  const parts = cache.split(ENTRY_MARK);
  const out: InboxEntry[] = [];
  const seenHashes = new Map<string, number>();
  let cursor = parts[0]!.length;

  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i]!;
    const rawSlice = `${ENTRY_MARK}${chunk}`;
    const startOffset = cursor;
    const endOffset = cursor + rawSlice.length;
    cursor = endOffset;

    const firstNewline = chunk.indexOf("\n");
    const header = (firstNewline >= 0 ? chunk.slice(0, firstNewline) : chunk).trim();
    const body = (firstNewline >= 0 ? chunk.slice(firstNewline + 1) : "").trim();

    let occurredAt = "";
    let kind: "user" | "final" = "user";
    let title = "Untitled";
    let threadId = "unknown";
    let link: string | null = null;

    const headerMatch = /^## (\S+) · (User message|Final answer \(thread completed\)) · (.+)$/.exec(header);
    if (headerMatch) {
      occurredAt = headerMatch[1]!;
      kind = headerMatch[2] === "User message" ? "user" : "final";
      let rest = headerMatch[3]!;
      const linkMatch = /\s+·\s+<([^>\s]+)>$/.exec(rest);
      if (linkMatch) {
        link = linkMatch[1]!;
        rest = rest.slice(0, linkMatch.index);
      }
      const idMatch = /\s+\(([^()\s]+)\)$/.exec(rest);
      if (idMatch) {
        threadId = idMatch[1]!;
        title = rest.slice(0, idMatch.index).trim() || "Untitled";
      } else {
        title = rest.trim() || "Untitled";
      }
    }

    const baseHash = shortHash(`cache:${rawSlice}`);
    const count = (seenHashes.get(baseHash) ?? 0) + 1;
    seenHashes.set(baseHash, count);
    const entryId = count === 1 ? `cache_${baseHash}` : `cache_${baseHash}_${count}`;

    out.push({
      v: 1,
      entryId,
      kind,
      threadId,
      title,
      link,
      occurredAt: occurredAt || new Date(0).toISOString(),
      text: body,
      rawSlice,
      startOffset,
      endOffset,
    });
  }
  return out;
}

export function formatCacheEntry(entry: Omit<InboxEntry, "v" | "entryId" | "rawSlice">): string {
  const label = entry.kind === "user" ? "User message" : "Final answer (thread completed)";
  const body = entry.text.trim().replaceAll(ENTRY_MARK.trim(), "<!-- chat-wishes entry (quoted) -->");
  const title = entry.title.replace(/\s+/g, " ").trim() || "Untitled";
  const link = entry.link && !/[\s<>]/.test(entry.link) ? ` · <${entry.link}>` : "";
  return `${ENTRY_MARK}## ${entry.occurredAt} · ${label} · ${title} (${entry.threadId})${link}\n\n${body}\n`;
}

export function isInboxFileMode(inbox: ValidatedMapEntry): boolean {
  if (inbox.absPath) {
    const stat = lstatSync(inbox.absPath, { throwIfNoEntry: false });
    if (stat) return stat.isFile();
  }
  return inbox.path.toLowerCase().endsWith(".md");
}

function monthFileName(ts: string): string {
  const match = /^(\d{4}-\d{2})/.exec(ts);
  if (match) return `${match[1]}.jsonl`;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}.jsonl`;
}

// Appends captured thread entries to `.personal-assistant/inbox/YYYY-MM.jsonl` under full confinement and Git-ignore checks.
export function appendInboxDirEntries(
  projectRoot: string,
  projectId: string,
  inboxRelPath: string,
  allowedRoots: readonly string[],
  entries: readonly InboxEntry[],
  homeDir?: string,
): void {
  if (entries.length === 0) return;
  const canonicalRoot = canonicalizePath(projectRoot, homeDir);
  if (inspectPathSegments(canonicalRoot, inboxRelPath) !== "ok") {
    throw new PathSafetyError("Inbox directory is a symlink or invalid");
  }
  const paDir = isInsidePaDir(inboxRelPath)
    ? ensurePersonalAssistantDir(canonicalRoot, projectId, allowedRoots, homeDir)
    : undefined;
  const inboxDir = resolveSafePath(join(canonicalRoot, inboxRelPath), canonicalRoot, allowedRoots, homeDir);
  if (inboxDir !== join(canonicalRoot, inboxRelPath)) {
    throw new PathSafetyError("Inbox directory is redirected");
  }
  const dirStat = lstatSync(inboxDir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new PathSafetyError("Inbox path is not a directory");

  const byFile = new Map<string, string[]>();
  for (const entry of entries) {
    const file = monthFileName(entry.occurredAt);
    const bucket = byFile.get(file) ?? [];
    const { rawSlice: _raw, ...wire } = entry;
    bucket.push(JSON.stringify(wire));
    byFile.set(file, bucket);
  }
  const probeTemp = atomicTempName();
  for (const [fileName, lines] of byFile) {
    const relPath = `${inboxRelPath}/${fileName}`;
    if (inspectPathSegments(canonicalRoot, relPath) !== "ok") {
      throw new PathSafetyError(`Inbox file ${fileName} is a symlink or invalid`);
    }
    const absPath = resolveSafePath(join(canonicalRoot, relPath), canonicalRoot, allowedRoots, homeDir);
    if (absPath !== join(canonicalRoot, relPath)) {
      throw new PathSafetyError(`Inbox file ${fileName} is redirected`);
    }
    if (paDir) ensureDirGitIgnored(absPath, probeTemp, paDir);
    mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    if (paDir) assertGitIgnored(absPath);
    const fd = openSync(absPath, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      let prefix = "";
      const size = fstatSync(fd).size;
      if (size > 0) {
        const lastByte = Buffer.alloc(1);
        if (readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 0x0a) prefix = "\n";
      }
      writeSync(fd, `${prefix}${lines.join("\n")}\n`, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
  }
}

// For file-mode cache.md, only untrimmed acks suppress entries so trimmed byte-identical entries never hide later copies.
export function getAckedEntryIds(db: Database, projectId: string, untrimmedOnly = false): Set<string> {
  const sql = untrimmedOnly
    ? "SELECT entry_id FROM inbox_ack WHERE project_id = ? AND trimmed_at IS NULL"
    : "SELECT entry_id FROM inbox_ack WHERE project_id = ?";
  const rows = db.query<{ entry_id: string }, [string]>(sql).all(projectId);
  return new Set(rows.map((r) => r.entry_id));
}

export function ackInboxEntries(
  db: Database,
  projectId: string,
  entryIds: readonly string[],
  nowMs = Date.now(),
  preTrimCounts?: ReadonlyMap<string, number>,
): void {
  if (entryIds.length === 0) return;
  db.transaction(() => {
    const stmt = db.query(
      `INSERT INTO inbox_ack (project_id, entry_id, acked_at, trimmed_at, pre_trim_count) VALUES (?, ?, ?, NULL, ?)
       ON CONFLICT(project_id, entry_id) DO UPDATE SET acked_at = excluded.acked_at, trimmed_at = NULL, pre_trim_count = excluded.pre_trim_count`,
    );
    for (const entryId of entryIds) stmt.run(projectId, entryId, nowMs, preTrimCounts?.get(entryId) ?? null);
  })();
}

// Parses `cache_<16-hex>` or `cache_<16-hex>_<ordinal>` without mistaking an all-digit 16-hex hash for an ordinal.
export const parseOrdinalId = (entryId: string): { base: string; ordinal: number } => {
  const m = /^(cache_[0-9a-f]{16})(?:_(\d+))?$/.exec(entryId);
  return m ? { base: m[1]!, ordinal: m[2] ? Number(m[2]) : 1 } : { base: entryId, ordinal: 1 };
};

const formatOrdinalId = (base: string, ordinal: number): string => (ordinal <= 1 ? base : `${base}_${ordinal}`);

// Counts total occurrences of each base cache entry hash in a parsed cache file (for crash-safe trim reconciliation).
export function cacheBaseHashCounts(entries: readonly InboxEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const { base } = parseOrdinalId(e.entryId);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return counts;
}

export function markInboxEntriesTrimmed(
  db: Database,
  projectId: string,
  entryIds: readonly string[],
  nowMs = Date.now(),
  remainingCounts?: ReadonlyMap<string, number>,
): void {
  if (entryIds.length === 0) return;
  db.transaction(() => {
    const stmt = db.query("UPDATE inbox_ack SET trimmed_at = ?, pre_trim_count = NULL WHERE project_id = ? AND entry_id = ?");
    const removedByBase = new Map<string, number>();
    for (const entryId of entryIds) {
      stmt.run(nowMs, projectId, entryId);
      const { base } = parseOrdinalId(entryId);
      removedByBase.set(base, (removedByBase.get(base) ?? 0) + 1);
    }
    if (!remainingCounts || removedByBase.size === 0) return;
    // Shift ordinals of any surviving untrimmed acks whose earlier byte-identical copies were trimmed from the front.
    const surviving = db
      .query<{ entry_id: string; acked_at: number }, [string]>(
        "SELECT entry_id, acked_at FROM inbox_ack WHERE project_id = ? AND trimmed_at IS NULL",
      )
      .all(projectId);
    const toShift = surviving
      .map((row) => ({ ...row, ...parseOrdinalId(row.entry_id) }))
      .filter((row) => (removedByBase.get(row.base) ?? 0) > 0)
      .sort((a, b) => a.ordinal - b.ordinal);
    const delStmt = db.query("DELETE FROM inbox_ack WHERE project_id = ? AND entry_id = ?");
    const upsertStmt = db.query(
      `INSERT INTO inbox_ack (project_id, entry_id, acked_at, trimmed_at, pre_trim_count) VALUES (?, ?, ?, NULL, ?)
       ON CONFLICT(project_id, entry_id) DO UPDATE SET acked_at = excluded.acked_at, trimmed_at = NULL, pre_trim_count = excluded.pre_trim_count`,
    );
    for (const row of toShift) {
      const shift = removedByBase.get(row.base) ?? 0;
      const nextOrd = row.ordinal - shift;
      delStmt.run(projectId, row.entry_id);
      if (nextOrd >= 1) {
        const nextId = formatOrdinalId(row.base, nextOrd);
        const remCount = remainingCounts.get(row.base) ?? null;
        upsertStmt.run(projectId, nextId, row.acked_at, remCount);
      }
    }
  })();
}

export type PendingInboxResult = {
  entries: InboxEntry[];
  oldestAt: number;
  mtimeMs: number;
  isFile: boolean;
  hasData: boolean;
  unreadable: boolean;
};

// Strict weak-order chronological sort: valid occurredAt timestamps ascending first, invalid timestamps last, file order breaks ties.
export function sortEntriesChronologically(entries: readonly InboxEntry[]): InboxEntry[] {
  return entries
    .map((entry, idx) => ({ entry, idx, ts: Date.parse(entry.occurredAt) }))
    .sort((a, b) => {
      const aFin = Number.isFinite(a.ts);
      const bFin = Number.isFinite(b.ts);
      if (aFin !== bFin) return aFin ? -1 : 1;
      if (aFin && bFin && a.ts !== b.ts) return a.ts - b.ts;
      return a.idx - b.idx;
    })
    .map((x) => x.entry);
}

// Reads unacknowledged inbox entries from either a legacy file inbox (cache.md) or a directory inbox (.personal-assistant/inbox/).
export function readPendingInboxEntries(
  db: Database,
  projectId: string,
  inbox: ValidatedMapEntry,
  canonicalRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
): PendingInboxResult {
  if (!inbox.valid || !inbox.absPath) {
    return { entries: [], oldestAt: Infinity, mtimeMs: -Infinity, isFile: false, hasData: false, unreadable: true };
  }
  const stat = lstatSync(inbox.absPath, { throwIfNoEntry: false });
  if (!stat) {
    return { entries: [], oldestAt: Infinity, mtimeMs: -Infinity, isFile: isInboxFileMode(inbox), hasData: false, unreadable: false };
  }
  if (stat.isFile()) {
    try {
      const content = readText(inbox.absPath) ?? "";
      const parsed = parseCacheEntries(content);
      const liveCounts = cacheBaseHashCounts(parsed);
      const ackRows = db
        .query<{ entry_id: string; acked_at: number; pre_trim_count: number | null }, [string]>(
          "SELECT entry_id, acked_at, pre_trim_count FROM inbox_ack WHERE project_id = ? AND trimmed_at IS NULL",
        )
        .all(projectId);
      const acked = new Set<string>();
      const autoTrimmed: string[] = [];
      for (const row of ackRows) {
        const { base, ordinal } = parseOrdinalId(row.entry_id);
        const liveCount = liveCounts.get(base) ?? 0;
        // If liveCount dropped below pre_trim_count, `removed = pre_trim_count - liveCount` leading copies were trimmed before a crash.
        if (row.pre_trim_count !== null && liveCount < row.pre_trim_count) {
          const removed = row.pre_trim_count - liveCount;
          if (ordinal <= removed) {
            autoTrimmed.push(row.entry_id);
          } else {
            // Surviving copy shifted down by `removed` ordinals on disk; keep it acknowledged under its shifted ordinal.
            acked.add(formatOrdinalId(base, ordinal - removed));
          }
        } else {
          acked.add(row.entry_id);
        }
      }
      if (autoTrimmed.length > 0) markInboxEntriesTrimmed(db, projectId, autoTrimmed, Date.now(), liveCounts);
      if (!content) return { entries: [], oldestAt: Infinity, mtimeMs: stat.mtimeMs, isFile: true, hasData: false, unreadable: false };
      const pending = sortEntriesChronologically(parsed.filter((e) => !acked.has(e.entryId)));
      let oldest = Infinity;
      for (const e of pending) {
        const t = Date.parse(e.occurredAt);
        if (Number.isFinite(t)) oldest = Math.min(oldest, t);
      }
      return { entries: pending, oldestAt: oldest, mtimeMs: stat.mtimeMs, isFile: true, hasData: pending.length > 0, unreadable: false };
    } catch {
      return { entries: [], oldestAt: Infinity, mtimeMs: -Infinity, isFile: true, hasData: false, unreadable: true };
    }
  }
  const acked = getAckedEntryIds(db, projectId, false);
  if (!stat.isDirectory()) {
    return { entries: [], oldestAt: Infinity, mtimeMs: -Infinity, isFile: false, hasData: false, unreadable: true };
  }
  try {
    const files = readdirSync(inbox.absPath).filter((name) => INBOX_FILE_NAME.test(name)).sort();
    const pending: InboxEntry[] = [];
    let latestMtime = stat.mtimeMs;
    for (const file of files) {
      const rel = `${inbox.path}/${file}`;
      if (inspectPathSegments(canonicalRoot, rel) !== "ok") continue;
      let absPath: string;
      try {
        absPath = resolveSafePath(join(canonicalRoot, rel), canonicalRoot, allowedRoots, homeDir);
      } catch {
        continue;
      }
      if (absPath !== join(canonicalRoot, rel)) continue;
      const fstat = lstatSync(absPath, { throwIfNoEntry: false });
      if (!fstat?.isFile()) continue;
      latestMtime = Math.max(latestMtime, fstat.mtimeMs);
      const raw = readRegularFile(absPath);
      if (!raw) continue;
      for (const line of raw.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = InboxEntrySchema.safeParse(JSON.parse(line));
          if (parsed.success && !acked.has(parsed.data.entryId)) pending.push(parsed.data);
        } catch {
          // Skip truncated or malformed JSONL lines.
        }
      }
    }
    const sortedPending = sortEntriesChronologically(pending);
    let oldest = Infinity;
    for (const e of sortedPending) {
      const t = Date.parse(e.occurredAt);
      if (Number.isFinite(t)) oldest = Math.min(oldest, t);
    }
    return { entries: sortedPending, oldestAt: oldest, mtimeMs: latestMtime, isFile: false, hasData: sortedPending.length > 0, unreadable: false };
  } catch {
    return { entries: [], oldestAt: Infinity, mtimeMs: -Infinity, isFile: false, hasData: false, unreadable: true };
  }
}

// Selects a bounded prefix of pending inbox entries in source order for backlog import.
export function selectInboxBatch(
  entries: readonly InboxEntry[],
  maxChars = DEFAULT_BATCH_MAX_CHARS,
  maxEntries = DEFAULT_BATCH_MAX_ENTRIES,
): InboxEntry[] {
  const batch: InboxEntry[] = [];
  let chars = 0;
  for (const entry of entries) {
    if (batch.length >= maxEntries) break;
    const size = entry.text.length + entry.title.length + 120;
    if (batch.length > 0 && chars + size > maxChars) break;
    batch.push(entry);
    chars += size;
  }
  return batch;
}

// Verifies that every entry in the selected batch still sits at its exact pre-call offset in cache.md (rejecting rewritten prefixes).
export function verifyPendingCacheBatch(
  cacheContent: string,
  alreadyAckedIds: ReadonlySet<string>,
  batch: readonly InboxEntry[],
): boolean {
  if (batch.length === 0) return true;
  const parsed = parseCacheEntries(cacheContent);
  const pendingByOffset = new Map(
    parsed.filter((e) => !alreadyAckedIds.has(e.entryId) && e.startOffset !== undefined).map((e) => [e.startOffset!, e]),
  );
  for (const expected of batch) {
    if (expected.startOffset === undefined || !expected.rawSlice) return false;
    const actual = pendingByOffset.get(expected.startOffset);
    if (!actual || !actual.rawSlice?.startsWith(expected.rawSlice)) return false;
  }
  return true;
}

// Trims contiguous leading acknowledged entries from a legacy `cache.md` file while preserving any leading preamble and appended suffixes.
export function trimAckedCachePrefix(
  cachePath: string,
  ackedIds: ReadonlySet<string>,
  batch: readonly InboxEntry[],
  options?: { beforeWrite?: (tempPath: string) => void; validate?: () => void },
): { ok: boolean; trimmedIds: string[]; remainingCounts: Map<string, number> } {
  const batchById = new Map(batch.map((e) => [e.entryId, e]));
  const batchByOffset = new Map(
    batch.filter((e) => e.startOffset !== undefined).map((e) => [e.startOffset!, e]),
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = readText(cachePath);
    if (current === undefined) return { ok: true, trimmedIds: [], remainingCounts: new Map() };
    const entries = parseCacheEntries(current);
    const preambleEnd = entries[0]?.startOffset ?? current.length;
    const preamble = current.slice(0, preambleEnd);

    // First verify that any batch entries at the start of the file were not overwritten by a different prefix.
    for (const b of batch) {
      if (b.startOffset !== undefined && b.rawSlice && !current.startsWith(b.rawSlice, b.startOffset)) {
        return { ok: false, trimmedIds: [], remainingCounts: new Map() };
      }
    }

    // Trim only contiguous leading entries that are acknowledged (using actual entry.entryId first, never misattributing an earlier acked copy).
    const trimmedIds: string[] = [];
    let cutAt = preambleEnd;
    for (const entry of entries) {
      if (entry.startOffset === undefined || entry.endOffset === undefined) break;
      if (ackedIds.has(entry.entryId)) {
        const b = batchById.get(entry.entryId);
        if (b?.rawSlice && current.startsWith(b.rawSlice, entry.startOffset)) {
          cutAt = entry.startOffset + b.rawSlice.length;
          trimmedIds.push(entry.entryId);
          if (cutAt < entry.endOffset) break;
        } else {
          cutAt = entry.endOffset;
          trimmedIds.push(entry.entryId);
        }
        continue;
      }
      // Handle the case where arbitrary non-marker text was appended onto the last batch entry, changing its parsed entryId.
      const extended = batchByOffset.get(entry.startOffset);
      if (extended?.rawSlice && ackedIds.has(extended.entryId) && current.startsWith(extended.rawSlice, entry.startOffset)) {
        cutAt = entry.startOffset + extended.rawSlice.length;
        trimmedIds.push(extended.entryId);
        break;
      }
      break;
    }
    if (trimmedIds.length === 0) return { ok: true, trimmedIds: [], remainingCounts: cacheBaseHashCounts(entries) };
    const next = `${preamble}${current.slice(cutAt)}`;
    try {
      atomicWrite(cachePath, next, {
        expected: current,
        beforeWrite: options?.beforeWrite,
        validate: options?.validate,
      });
      return { ok: true, trimmedIds, remainingCounts: cacheBaseHashCounts(parseCacheEntries(next)) };
    } catch (error) {
      if (!(error instanceof WriteConflictError)) throw error;
    }
  }
  return { ok: false, trimmedIds: [], remainingCounts: new Map() };
}
