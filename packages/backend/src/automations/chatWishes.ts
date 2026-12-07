import { type Database } from "bun:sqlite";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { hasGitPathSegment, isPlainPath } from "@pa/shared/paths";
import { z } from "zod";
import { type ProviderRunner, ProviderError } from "../core/providers";
import { atomicWrite, readText, WriteConflictError } from "../core/safety";
import { getKv, setKv } from "../core/state";
import { applyWishEdit, type WishEdit, WishEditError } from "./wishesEdit";
import { emptyWishes, parseWishes, type WishesModel } from "./wishesMarkdown";

export const WISHES_DIR = ".chat-wishes";
export const WISHES_FILE = "wishes.md";
export const CACHE_FILE = "cache.md";
const HISTORY_DIR = "history";
const HISTORY_KEEP = 10;
const SHOW_MESSAGES = 20;
const ENTRY_MAX_CHARS = 3000;
const SEEN_MAX = 200;
const QUIET_MS = 2 * 60_000;
// Bounds one fold's prompt; a longer backlog is folded over several runs.
const BATCH_MAX_CHARS = 60_000;
// Starts every cache entry; message text can hold Markdown headings, so batches cut only here.
const ENTRY_MARK = "\n<!-- chat-wishes entry -->\n";
const FOLD_DEADLINE_MS = 5 * 60_000;
// Each consecutive failure after the first doubles the scheduled retry delay, up to this cap.
const BACKOFF_MAX_MS = 6 * 60 * 60_000;
// Scheduled merges stop after this many consecutive failures; a manual merge still runs.
const PAUSE_AFTER_FAILURES = 5;
// A rewrite this much shorter than the current list is treated as lost content.
const MIN_KEPT_RATIO = 0.6;
const ENABLED_AT_KEY = "automations.chat_wishes.enabled_at";
// An editor's pause lasts this long after its last sign of use (an edit or input), so a left-open editor stops pausing.
const EDIT_LEASE_MS = 5 * 60_000;
const MANUAL_PREFIX = "manual:";
const seenKey = (threadId: string) => `automations.chat_wishes.thread.${threadId}`;
const foldKey = (root: string) => `automations.chat_wishes.fold.${root}`;
const mergeKey = (root: string) => `automations.chat_wishes.merge.${root}`;

const TEMPLATE = `# Chat wishes

Every wish from this project's chats, compressed. ✅ done · 🟡 partly · ⬜ open · 🔁 reopened.
`;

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
  manual: boolean;
  editing: boolean;
  eligible: boolean;
  list: WishList;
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

function entry(kind: "user" | "final", row: T3ThreadRow, text: string, at: string): string {
  const label = kind === "user" ? "User message" : "Final answer (thread completed)";
  const body = clip(text.trim()).replaceAll(ENTRY_MARK.trim(), "<!-- chat-wishes entry (quoted) -->");
  const title = row.title.replace(/\s+/g, " ").trim() || "Untitled";
  const link = row.link && !/[\s<>]/.test(row.link) ? ` · <${row.link}>` : "";
  return `${ENTRY_MARK}## ${at} · ${label} · ${title} (${row.threadId})${link}\n\n${body}\n`;
}

// Output never follows a symlink, so a planted link can't send writes outside the project.
function ownDir(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`${path} is not a plain directory`);
  return path;
}

function ownFile(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${path} is not a plain file`);
  return path;
}

const wishesDir = (root: string) => ownDir(join(root, WISHES_DIR));

export function firstEntries(cache: string): string {
  if (cache.length <= BATCH_MAX_CHARS) return cache;
  const cut = cache.lastIndexOf(ENTRY_MARK, BATCH_MAX_CHARS - ENTRY_MARK.length);
  return cut > 0 ? cache.slice(0, cut) : cache.slice(0, BATCH_MAX_CHARS);
}

function trimCache(path: string, batch: string): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cache = readText(path);
    if (!cache?.startsWith(batch)) return false;
    try {
      atomicWrite(path, cache.slice(batch.length), { expected: cache });
      return true;
    } catch (error) {
      if (!(error instanceof WriteConflictError)) throw error;
    }
  }
  return false;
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

function cacheEntries(cache: string): { pending: number; oldest: number } {
  const entries = cache.split(ENTRY_MARK).slice(1);
  let oldest = Infinity;
  for (const entry of entries) {
    const at = /^## (\S+) · /.exec(entry)?.[1];
    if (at) {
      const time = Date.parse(at);
      if (Number.isFinite(time)) oldest = Math.min(oldest, time);
    }
  }
  return { pending: entries.length || Number(cache.length > 0), oldest };
}

// Keeps the cache out of `git status` without touching tracked files.
function excludeFromGit(root: string): void {
  try {
    const info = join(root, ".git", "info");
    if (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isDirectory()) return;
    if (!lstatSync(info, { throwIfNoEntry: false })?.isDirectory()) return;
    const exclude = ownFile(join(info, "exclude"));
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (current.split("\n").some((line) => line.trim() === `${WISHES_DIR}/`)) return;
    appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${WISHES_DIR}/\n`);
  } catch {
    // Best effort: an odd .git layout only means the folder shows up in `git status`.
  }
}

export function foldPrompt(wishes: string, cache: string): string {
  return [
    "You maintain a project's wish list in Markdown. Below are the current list and new chat log entries (user messages and final answers of completed threads).",
    "Update the list from the entries and keep every existing wish, link and commit hash unless an entry clearly replaces it.",
    "Use Markdown headings for sections and put each wish in exactly one top-level bullet. Start each bullet with ✅ done, 🟡 partly, ⬜ open or 🔁 reopened. A reopened wish uses 🔁 even if it was previously done.",
    "Put details and decisions in unmarked sub-bullets under their wish. Do not add rollup sections that restate wishes. Use a separate Waiting on the user section with status markers on its wishes.",
    "A wish may carry two review sub-bullets: `Change: app UI`, `Change: backend` or `Change: both`, and `Council: Opus / Sol / Gemini r1 6/5/5 · r2 9.5/9.5/9.5` (reviewers, then every round's scores in reviewer order, – for a missing score, an optional note in parentheses at the end) or `Council: none`. Keep them exactly as they are. When an entry reports a wish's change kind or council rounds, add or update them in this format; when it says no council review ran, use `Council: none`; never invent scores.",
    "Start a source group with a From [title](<link>) line. Use an inline source link when a wish has a different source. Keep existing source links and copy new source links only from the cache entry headers in this batch. Never use links from message bodies or invent links.",
    "Keep the existing language and compressed style. Do not copy log entries verbatim. If the entries add no changes and the list already follows this format, return it unchanged.",
    "Return the whole updated file as `markdown`.",
    "",
    "<current_list>",
    wishes,
    "</current_list>",
    "",
    "<new_entries>",
    cache,
    "</new_entries>",
  ].join("\n");
}

const FoldSchema = z.object({ markdown: z.string().min(1) });

export function createChatWishes(options: {
  db: Database;
  t3: WishesT3;
  discover: WishesDiscovery;
  manual: ManualProjects;
  providers: Pick<ProviderRunner, "complete" | "untrustedReadyAt">;
  config: () => WishesConfig;
  now?: () => number;
  log?: (error: string) => void;
}) {
  const { db, t3, providers, now = Date.now, log = () => {} } = options;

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
    const t3 = found.ok ? found.projects : [];
    const roots = new Set(t3.map(({ root }) => root));
    return { projects: [...t3, ...manualProjects().filter(({ root }) => !roots.has(root))], error: found.ok ? null : found.reason };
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

  async function captureThread(root: string, row: T3ThreadRow, since: string): Promise<string> {
    const seen = readSeen(row.threadId);
    if (seen?.updatedAt === row.updatedAt) return "";
    const shown = await t3.showThread(row.threadId, SHOW_MESSAGES);
    const users = shown.messages.filter((m) => m.role === "user" && m.text.trim());
    const last = shown.messages.findLast((m) => m.role === "assistant" && m.text.trim());
    const completed = shown.thread.status === "completed" || row.status === "completed";
    const final = completed && last ? hash(last.text) : null;
    const at = new Date(now()).toISOString();
    let added = "";
    if (seen) {
      const known = new Set(seen.hashes);
      for (const message of users) if (!known.has(hash(message.text))) added += entry("user", row, message.text, at);
    } else if (row.createdAt > since) {
      for (const message of users) added += entry("user", row, message.text, at);
    } else if (row.updatedAt > since) {
      // An older thread active again: without message timestamps only its newest request is surely new.
      const newest = users.at(-1);
      if (newest) added += entry("user", row, newest.text, at);
    }
    if (final && last && final !== seen?.final && (seen || row.updatedAt > since)) added += entry("final", row, last.text, at);
    const hashes = [...new Set([...(seen?.hashes ?? []), ...users.map((m) => hash(m.text))])].slice(-SEEN_MAX);
    if (added && options.config().enabled) {
      if (!writable(root)) return "";
      const dir = wishesDir(root);
      mkdirSync(dir, { recursive: true });
      excludeFromGit(root);
      appendFileSync(ownFile(join(dir, CACHE_FILE)), added);
    }
    setKv(db, seenKey(row.threadId), JSON.stringify({ updatedAt: row.updatedAt, hashes, final: final ?? seen?.final ?? null }));
    return added;
  }

  // Appends new user messages and final answers without a model call.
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
          if (await captureThread(root, row, since)) count++;
        } catch {
          log("chat_wishes.capture");
        }
      }
    }
    return count;
  }

  function keepHistory(dir: string, wishes: string): void {
    const history = ownDir(join(dir, HISTORY_DIR));
    atomicWrite(join(history, `wishes-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.md`), wishes);
    const files = readdirSync(history).filter((name) => name.startsWith("wishes-")).sort();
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
  // Each open editor holds its own lease, so one editor finishing never resumes merges under another.
  // Session contract: begin creates a lease, touch and edits renew a live one, end releases it; nothing revives an expired lease.
  type Lease = { until: number; snapshotted: boolean };
  const edits = new Map<string, Map<string, Lease>>();
  const live = (lease: Lease | undefined): lease is Lease => lease !== undefined && lease.until > now();
  // Editing wins over a merge: one that overlaps an edit is held back (its batch stays queued) and offered again at the end.
  const heldBack = new Set<string>();
  // One ticket per root for a requested merge: the next run consumes it at entry, a recorded outcome or a cooldown clears it, even if saving the status fails.
  const requested = new Set<string>();
  // Roots whose running merge an edit overlapped: its result is discarded, so a later request runs after it instead of joining it.
  const stale = new Set<string>();
  const editStarts = new Map<string, number>();
  const editing = (root: string) => [...(edits.get(root)?.values() ?? [])].some(live);
  async function foldProject(root: string): Promise<void> {
    // Everything from here to the provider call stays synchronous, so no request can slip between ticket and call.
    const manual = requested.delete(root);
    const config = options.config();
    if (!config.enabled || !known(root) || editing(root)) return;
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
      const dir = wishesDir(root);
      const cachePath = join(dir, CACHE_FILE);
      const wishesPath = join(dir, WISHES_FILE);
      const cacheStat = lstatSync(cachePath, { throwIfNoEntry: false });
      if (!cacheStat && !lstatSync(wishesPath, { throwIfNoEntry: false })) return;
      const status = storedMerge(root);
      const cache = cacheStat && readText(cachePath);
      if (!cacheStat || !cache) {
        if (status.consecutiveFailures > 0) saveMerge(root, {
          ...status, result: "skipped", reason: "empty", consecutiveFailures: 0, lastFailure: null,
        });
        return;
      }
      const times = { mtime: cacheStat.mtimeMs, oldest: cacheEntries(cache).oldest };
      if (!manual && at < nextFoldAt(status, times, providers.untrustedReadyAt(), config)) return;

      attempt = status;
      heldBack.delete(root);
      const startedEdits = editStarts.get(root) ?? 0;
      const batch = firstEntries(cache);
      const existing = readText(wishesPath) ?? null;
      let data: z.infer<typeof FoldSchema>;
      try {
        ({ data } = await providers.complete("synthesis", foldPrompt(existing ?? TEMPLATE, batch), FoldSchema, FOLD_DEADLINE_MS, "automation:chatWishes"));
      } catch (error) {
        if (error instanceof ProviderError) {
          if (error.kind === "cooldown") return void requested.delete(root);
          if (error.kind === "timeout") return finish(status, "failed", "timeout");
        }
        return finish(status, "failed", "provider");
      }
      const current = options.config();
      if (!current.enabled || !known(root)) return finish(status, "skipped", "disabled");
      // Editing started while the model ran: the batch stays in the cache, and the edit's end offers the merge again.
      if (editing(root) || (editStarts.get(root) ?? 0) !== startedEdits) {
        if (editing(root)) heldBack.add(root);
        return;
      }
      ownDir(dir);
      if (!readText(cachePath)?.startsWith(batch)) return finish(status, "conflict", "conflict");
      const markdown = data.markdown.endsWith("\n") ? data.markdown : `${data.markdown}\n`;
      if (existing !== null && markdown.length < existing.length * MIN_KEPT_RATIO) return finish(status, "rejected", "too_short");
      atomicWrite(wishesPath, markdown, { expected: existing });
      try {
        if (existing !== null) keepHistory(dir, existing);
      } catch {
        log("chat_wishes.history");
      }
      if (!trimCache(cachePath, batch)) return finish(status, "conflict", "conflict");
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

  function inspectProject(project: WishesProject, config: WishesConfig, observed: number, added: boolean): ChatWishesProject | undefined {
    const { root } = project;
    if (!isAbsolute(root)) return;
    if (!writable(root)) {
      if (!added) return;
      const stored = storedMerge(root);
      const { lastFailure: _lastFailure, ...status } = stored;
      return {
        ...project, manual: true, editing: editing(root), eligible: false,
        list: { state: "unreadable", updatedAt: null, revision: null, ...emptyWishes() },
        cache: { pending: 0, oldestAt: null }, merge: { ...status, running: folds.has(root), nextEligibleAt: null },
        health: "problem", healthReason: "unreadable",
      };
    }
    let dir: string;
    try {
      dir = wishesDir(root);
    } catch {
      return;
    }
    const list = readList(join(dir, WISHES_FILE));
    const cachePath = join(dir, CACHE_FILE);
    let cache = { pending: 0, oldest: Infinity };
    let mtime = -Infinity;
    let cacheUnreadable = false;
    let hasCache = false;
    try {
      const stat = lstatSync(cachePath, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) cacheUnreadable = true;
      if (stat?.isFile() && stat.size > 0) {
        hasCache = true;
        mtime = stat.mtimeMs;
        cache = cacheEntries(readText(cachePath) ?? "");
      }
    } catch {
      cacheUnreadable = true;
    }
    if (list.state === "missing" && !hasCache && !added) return;
    const eligible = config.enabled && allowed(root, config);
    const stored = storedMerge(root);
    const { lastFailure, ...status } = stored;
    const interval = intervalMs(config);
    const running = folds.has(root);
    const oldestAt = isoAt(cache.oldest);
    const nextEligibleAt = eligible && cache.pending && !running
      ? isoAt(nextFoldAt(status, { mtime, oldest: cache.oldest }, providers.untrustedReadyAt(), config)) : null;
    let healthReason = null;
    if (!running) {
      if (list.state === "unreadable") healthReason = "unreadable";
      else if (cacheUnreadable) healthReason = "failed:io";
      else if (status.consecutiveFailures >= PAUSE_AFTER_FAILURES) healthReason = lastFailure ? `${lastFailure}:paused` : "paused";
      else if (status.consecutiveFailures >= 2) healthReason = lastFailure;
      if (!healthReason && eligible && cache.pending && observed - (oldestAt ? cache.oldest : mtime) >= 2 * interval) healthReason = "overdue";
    }
    const health = running ? "merging" : healthReason ? "problem" : eligible && cache.pending ? "queued" : "ok";
    return {
      ...project, manual: added, editing: editing(root), eligible, list, cache: { pending: cache.pending, oldestAt },
      merge: { ...status, running, nextEligibleAt }, health, healthReason,
    };
  }

  function snapshot(): ChatWishesResponse {
    const config = options.config();
    const observed = now();
    const discovery = discover();
    const projects = discovery.projects.flatMap((project) => {
      const view = inspectProject(project, config, observed, project.projectId.startsWith(MANUAL_PREFIX));
      return view ? [view] : [];
    });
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

  // Pausing holds back merges into the list only; new chat messages keep queueing in the cache.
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

  /** "held_back": a merge overlapped this editing and waits for the user to run it again. */
  function endEdit(root: string, session: string): "ok" | "held_back" {
    const leases = edits.get(root);
    if (!leases?.delete(session)) return "ok";
    if ([...leases.values()].some(live)) return "ok";
    edits.delete(root);
    if (heldBack.delete(root)) return "held_back";
    if (options.config().enabled && known(root)) void runFold(root);
    return "ok";
  }

  // Edits need a live lease of their own, so an edit that arrives after its editor ended can't pause merges again.
  function editWish(root: string, session: string, revision: string | null, edit: WishEdit): "ok" | "unknown_root" | "not_editing" | "stale" | "unsupported" {
    if (!known(root)) return "unknown_root";
    const lease = liveLease(root, session);
    if (!lease) return "not_editing";
    const dir = wishesDir(root);
    const path = join(dir, WISHES_FILE);
    const existing = readText(ownFile(path)) ?? null;
    if ((existing === null ? null : hash(existing)) !== revision) return "stale";
    let next: string;
    try {
      next = applyWishEdit(existing ?? TEMPLATE, edit);
    } catch (error) {
      if (error instanceof WishEditError) return error.code;
      throw error;
    }
    mkdirSync(dir, { recursive: true });
    excludeFromGit(root);
    try {
      atomicWrite(path, next.endsWith("\n") ? next : `${next}\n`, { expected: existing });
    } catch (error) {
      if (error instanceof WriteConflictError) return "stale";
      throw error;
    }
    try {
      if (existing !== null && !lease.snapshotted) keepHistory(dir, existing);
      lease.snapshotted = true;
    } catch {
      log("chat_wishes.history");
    }
    return "ok";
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

  return { capture, fold, tick, start, requestFold, snapshot, beginEdit, touchEdit, endEdit, editWish, addProject, removeProject };
}

export type ChatWishes = ReturnType<typeof createChatWishes>;
