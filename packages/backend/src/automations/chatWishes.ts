import { type Database } from "bun:sqlite";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { z } from "zod";
import { type Complete, ProviderError } from "../core/providers";
import { atomicWrite, readText, WriteConflictError } from "../core/safety";
import { getKv, setKv } from "../core/state";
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
// A rewrite this much shorter than the current list is treated as lost content.
const MIN_KEPT_RATIO = 0.6;
const ENABLED_AT_KEY = "automations.chat_wishes.enabled_at";
const seenKey = (threadId: string) => `automations.chat_wishes.thread.${threadId}`;
const foldKey = (root: string) => `automations.chat_wishes.fold.${root}`;
const mergeKey = (root: string) => `automations.chat_wishes.merge.${root}`;

const TEMPLATE = `# Chat wishes

Every wish from this project's chats, compressed. ✅ done · 🟡 partly · ⬜ open · 🔁 reopened.
`;

const SeenSchema = z.object({ updatedAt: z.string(), hashes: z.array(z.string()), final: z.string().nullable() });
type Seen = z.infer<typeof SeenSchema>;

export type WishesProject = { projectId: string; name: string; root: string };
export type WishesDiscovery = () => { ok: true; projects: WishesProject[] } | { ok: false; reason: "t3_discovery" };
type WishesConfig = { enabled: boolean; fold_interval_min: number; exclude_roots: string[] };

const MergeStatusSchema = z.object({
  lastAttemptAt: z.iso.datetime().nullable(),
  lastSuccessAt: z.iso.datetime().nullable(),
  result: z.enum(["folded", "skipped", "conflict", "rejected", "failed"]).nullable(),
  reason: z.enum(["empty", "not_quiet", "interval", "disabled", "conflict", "too_short", "provider", "timeout", "io"]).nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  nextEligibleAt: z.iso.datetime().nullable(),
});
const StoredMergeSchema = MergeStatusSchema.extend({
  providerReadyAt: z.iso.datetime().nullable().default(null),
  lastFailure: z.string().regex(/^(conflict:conflict|rejected:too_short|failed:(provider|timeout|io))$/).nullable().default(null),
});
type StoredMerge = z.infer<typeof StoredMergeSchema>;
type MergeStatus = z.infer<typeof MergeStatusSchema> & { running: boolean };
type WishList = WishesModel & { state: "ready" | "missing" | "unreadable"; updatedAt: string | null };
type ChatWishesProject = WishesProject & {
  eligible: boolean;
  list: WishList;
  cache: { pending: number; oldestAt: string | null };
  merge: MergeStatus;
  health: "ok" | "merging" | "queued" | "problem";
  healthReason: string | null;
};
export type ChatWishesResponse = {
  version: 1; enabled: boolean; intervalMin: number; observedAt: string; discoveryError: string | null; projects: ChatWishesProject[];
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

type CacheTimes = { mtime: number; oldest: number };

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
  complete: Complete;
  config: () => WishesConfig;
  now?: () => number;
  log?: (error: string) => void;
}) {
  const { db, t3, complete, now = Date.now, log = () => {} } = options;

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

  const allowed = (root: string, config: WishesConfig) =>
    isAbsolute(root) && !root.split("/").includes(".t3") && !config.exclude_roots.includes(root);

  async function captureThread(root: string, row: T3ThreadRow, since: string): Promise<string> {
    const seen = readSeen(row.threadId);
    if (seen?.updatedAt === row.updatedAt) return "";
    const shown = await t3.showThread(row.threadId, SHOW_MESSAGES);
    const users = shown.messages.filter((m) => m.role === "user" && m.text.trim());
    const last = shown.messages.findLast((m) => m.role === "assistant" && m.text.trim());
    const completed = shown.thread.status === "completed" || row.status === "completed";
    const final = completed && last ? hash(last.text) : null;
    const at = row.updatedAt;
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
      const dir = wishesDir(root);
      mkdirSync(dir, { recursive: true });
      excludeFromGit(root);
      appendFileSync(ownFile(join(dir, CACHE_FILE)), added);
    }
    setKv(db, seenKey(row.threadId), JSON.stringify({ updatedAt: row.updatedAt, hashes, final: final ?? seen?.final ?? null }));
    return added;
  }

  /** Appends new user messages and final answers to each project's cache; no LLM involved. */
  async function capture(): Promise<number> {
    if (!options.config().enabled) return 0;
    const since = enabledAt();
    const discovery = options.discover();
    if (!discovery.ok) {
      log("chat_wishes.discovery");
      return 0;
    }
    let count = 0;
    for (const { projectId, root } of discovery.projects) {
      if (!allowed(root, options.config()) || !existsSync(root)) continue;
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

  const isoAt = (time: number) => Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;
  const timeOf = (at: string | null) => at === null ? -Infinity : Date.parse(at);
  const intervalMs = (config: WishesConfig) => config.fold_interval_min * 60_000;
  const quietAt = ({ mtime, oldest }: CacheTimes, interval: number) => Math.min(mtime + QUIET_MS, oldest + interval);
  const scheduledAt = (status: Pick<StoredMerge, "lastAttemptAt" | "providerReadyAt">, interval: number) =>
    Math.max(timeOf(status.lastAttemptAt) + interval, timeOf(status.providerReadyAt));
  const nextFoldAt = (status: StoredMerge, cache: CacheTimes, interval: number) => Math.max(scheduledAt(status, interval), quietAt(cache, interval));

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
      result: null, reason: null, consecutiveFailures: 0, nextEligibleAt: null,
      providerReadyAt: null, lastFailure: null,
    };
  }

  const saveMerge = db.transaction((root: string, status: StoredMerge) => {
    const text = JSON.stringify(status);
    if (getKv(db, mergeKey(root)) !== text) setKv(db, mergeKey(root), text);
    const key = foldKey(root);
    if (status.lastAttemptAt === null) {
      if (getKv(db, key) !== null) db.run("DELETE FROM kv_state WHERE key = ?", [key]);
    } else {
      const time = String(Date.parse(status.lastAttemptAt));
      if (getKv(db, key) !== time) setKv(db, key, time);
    }
  });

  const folds = new Map<string, Promise<void>>();
  async function foldProject(root: string, manual: boolean): Promise<void> {
    let status = storedMerge(root);
    const config = options.config();
    const interval = intervalMs(config);
    let pending: CacheTimes | null = null;
    const remember = (update: StoredMerge) => saveMerge(root, {
      ...update, nextEligibleAt: pending && update.reason !== "disabled" ? isoAt(nextFoldAt(update, pending, interval)) : null,
    });
    const finish = (result: NonNullable<StoredMerge["result"]>, reason: StoredMerge["reason"]) => {
      const failed = result === "conflict" || result === "rejected" || result === "failed";
      remember({
        ...status, result, reason,
        consecutiveFailures: result === "folded" ? 0 : status.consecutiveFailures + Number(failed),
        lastSuccessAt: result === "folded" ? isoAt(now()) : status.lastSuccessAt,
        lastFailure: result === "folded" ? null : failed ? `${result}:${reason}` : status.lastFailure,
      });
      if (failed) log(`chat_wishes.fold.${reason}`);
    };

    if (!config.enabled || !allowed(root, config)) return finish("skipped", "disabled");
    const at = now();
    try {
      const dir = wishesDir(root);
      const cachePath = ownFile(join(dir, CACHE_FILE));
      const cacheStat = lstatSync(cachePath, { throwIfNoEntry: false });
      const cache = cacheStat?.size ? readText(cachePath) : undefined;
      if (!cacheStat || !cache) return finish("skipped", "empty");
      pending = { mtime: cacheStat.mtimeMs, oldest: cacheEntries(cache).oldest };
      if (!manual && at < scheduledAt(status, interval)) return finish("skipped", "interval");
      if (!manual && at < quietAt(pending, interval)) return finish("skipped", "not_quiet");

      const batch = firstEntries(cache);
      const wishesPath = ownFile(join(dir, WISHES_FILE));
      const existing = readText(wishesPath) ?? null;
      const previous = status;
      status = { ...status, lastAttemptAt: isoAt(at), providerReadyAt: null };
      remember(status);
      let data: z.infer<typeof FoldSchema>;
      try {
        ({ data } = await complete("synthesis", foldPrompt(existing ?? TEMPLATE, batch), FoldSchema, FOLD_DEADLINE_MS, "automation:chatWishes"));
      } catch (error) {
        if (error instanceof ProviderError) {
          if (error.kind === "cooldown") {
            remember({ ...previous, result: "failed", reason: "provider", providerReadyAt: isoAt(error.retryAt ?? at + QUIET_MS) });
            log("chat_wishes.fold.provider");
            return;
          }
          status.providerReadyAt = isoAt(error.retryAt ?? -Infinity);
          if (error.kind === "timeout") return finish("failed", "timeout");
        }
        return finish("failed", "provider");
      }
      const current = options.config();
      if (!current.enabled || !allowed(root, current)) return finish("skipped", "disabled");
      ownDir(dir);
      const after = readText(cachePath);
      if (!after?.startsWith(batch)) return finish("conflict", "conflict");
      const markdown = data.markdown.endsWith("\n") ? data.markdown : `${data.markdown}\n`;
      if (existing !== null && markdown.length < existing.length * MIN_KEPT_RATIO) return finish("rejected", "too_short");
      atomicWrite(wishesPath, markdown, { expected: existing });
      try {
        if (existing !== null) keepHistory(dir, existing);
      } catch {
        log("chat_wishes.history");
      }
      const remainder = after.slice(batch.length);
      atomicWrite(cachePath, remainder, { expected: after });
      pending = remainder ? { mtime: now(), oldest: cacheEntries(remainder).oldest } : null;
      finish("folded", null);
    } catch (error) {
      if (error instanceof WriteConflictError) return finish("conflict", "conflict");
      finish("failed", "io");
    }
  }

  function runFold(root: string, manual: boolean): Promise<void> {
    const inFlight = folds.get(root);
    if (inFlight) return inFlight;
    const work = Promise.resolve().then(() => foldProject(root, manual))
      .catch(() => log("chat_wishes.fold.io")).finally(() => folds.delete(root));
    folds.set(root, work);
    return work;
  }

  async function fold(): Promise<void> {
    const discovery = options.discover();
    if (!discovery.ok) return;
    const roots = new Set(discovery.projects.map(({ root }) => root));
    for (const root of roots) {
      if (allowed(root, options.config())) await runFold(root, false);
    }
  }

  function requestFold(root: string, discover: WishesDiscovery): "accepted" | "disabled" | "unknown_root" {
    const config = options.config();
    if (!config.enabled) return "disabled";
    const discovery = discover();
    if (!discovery.ok || !allowed(root, config) || !discovery.projects.some((project) => project.root === root)) return "unknown_root";
    void runFold(root, true);
    return "accepted";
  }

  const parsedLists = new Map<string, { stamp: string; model: WishesModel }>();
  function readList(path: string): WishList {
    let updatedAt: string | null = null;
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        parsedLists.delete(path);
        return { state: stat ? "unreadable" : "missing", updatedAt: stat ? isoAt(stat.mtimeMs) : null, ...emptyWishes() };
      }
      updatedAt = isoAt(stat.mtimeMs);
      const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}:${stat.size}`;
      let parsed = parsedLists.get(path);
      if (parsed?.stamp !== stamp) {
        const markdown = readText(path);
        if (markdown === undefined) return { state: "missing", updatedAt: null, ...emptyWishes() };
        parsed = { stamp, model: parseWishes(markdown) };
        parsedLists.set(path, parsed);
      }
      return { state: "ready", updatedAt, ...parsed.model };
    } catch {
      parsedLists.delete(path);
      return { state: "unreadable", updatedAt, ...emptyWishes() };
    }
  }

  function inspectProject(project: WishesProject, config: WishesConfig, observed: number): ChatWishesProject | undefined {
    const { root } = project;
    if (!isAbsolute(root)) return;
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
    if (list.state === "missing" && !hasCache) return;
    const eligible = config.enabled && allowed(root, config);
    const stored = storedMerge(root);
    const { lastFailure, providerReadyAt: _providerReadyAt, ...status } = stored;
    const interval = intervalMs(config);
    const running = folds.has(root);
    const oldestAt = isoAt(cache.oldest);
    const nextEligibleAt = eligible && cache.pending && !running
      ? isoAt(nextFoldAt(stored, { mtime, oldest: cache.oldest }, interval)) : null;
    let healthReason = null;
    if (!running) {
      if (list.state === "unreadable") healthReason = "unreadable";
      else if (cacheUnreadable) healthReason = "failed:io";
      else if (status.consecutiveFailures >= 2) healthReason = lastFailure;
      if (!healthReason && eligible && cache.pending && observed - (oldestAt ? cache.oldest : mtime) >= 2 * interval) healthReason = "overdue";
    }
    const health = running ? "merging" : healthReason ? "problem" : eligible && cache.pending ? "queued" : "ok";
    return {
      ...project, eligible, list, cache: { pending: cache.pending, oldestAt },
      merge: { ...status, running, nextEligibleAt }, health, healthReason,
    };
  }

  function snapshot(discover: WishesDiscovery): ChatWishesResponse {
    const config = options.config();
    const observed = now();
    const discovery = discover();
    const projects = discovery.ok ? discovery.projects.flatMap((project) => {
      const view = inspectProject(project, config, observed);
      return view ? [view] : [];
    }) : [];
    return {
      version: 1, enabled: config.enabled, intervalMin: config.fold_interval_min,
      observedAt: new Date(observed).toISOString(), discoveryError: discovery.ok ? null : discovery.reason, projects,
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

  return { capture, fold, tick, start, requestFold, snapshot };
}

export type ChatWishes = ReturnType<typeof createChatWishes>;
