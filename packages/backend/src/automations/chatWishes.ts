import { type Database } from "bun:sqlite";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { z } from "zod";
import { type Complete, ProviderError } from "../core/providers";
import { atomicWrite, WriteConflictError } from "../core/safety";
import { getKv, setKv } from "../core/state";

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

const TEMPLATE = `# Chat wishes

Every wish from this project's chats, compressed. ✅ done · 🟡 partly · ⬜ open.
`;

const SeenSchema = z.object({ updatedAt: z.string(), hashes: z.array(z.string()), final: z.string().nullable() });
type Seen = z.infer<typeof SeenSchema>;

export type WishesProject = { projectId: string; root: string };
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
  return `${ENTRY_MARK}## ${at} · ${label} · ${title} (${row.threadId})\n\n${body}\n`;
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
    "Update the list from the entries: add new wishes, mark items done (✅), partly done (🟡) or still open (⬜) as the entries show, and record decisions the user made.",
    "Keep every existing item, section, link and commit hash unless an entry clearly replaces it. Keep the existing structure, language and compressed style. Do not copy log entries verbatim.",
    "If nothing in the entries changes the list, return it unchanged.",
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
  projects: () => WishesProject[];
  complete: Complete;
  config: () => { enabled: boolean; fold_interval_min: number; exclude_roots: string[] };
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

  const projects = () => {
    const excluded = new Set(options.config().exclude_roots);
    return options.projects().filter(({ root }) => !excluded.has(root) && !root.includes("/.t3/"));
  };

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
    let count = 0;
    for (const { projectId, root } of projects()) {
      if (!existsSync(root)) continue;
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

  async function foldProject(root: string): Promise<"folded" | "skipped" | "rejected"> {
    const dir = wishesDir(root);
    const cachePath = ownFile(join(dir, CACHE_FILE));
    const wishesPath = ownFile(join(dir, WISHES_FILE));
    const cacheStat = lstatSync(cachePath, { throwIfNoEntry: false });
    if (!cacheStat?.isFile() || cacheStat.size === 0) return "skipped";
    const at = now();
    const interval = options.config().fold_interval_min * 60_000;
    const lastFold = Number(getKv(db, foldKey(root)) ?? 0);
    if (at - lastFold < interval) return "skipped";
    const cache = readFileSync(cachePath, "utf8");
    if (at - cacheStat.mtimeMs < QUIET_MS && at - cacheEntries(cache).oldest < interval) return "skipped";
    const batch = firstEntries(cache);
    const existing = existsSync(wishesPath) ? readFileSync(wishesPath, "utf8") : null;
    const wishesBefore = existing ?? TEMPLATE;
    const { data } = await complete("synthesis", foldPrompt(wishesBefore, batch), FoldSchema, FOLD_DEADLINE_MS, "automation:chatWishes").then((reply) => {
      setKv(db, foldKey(root), String(at));
      return reply;
    }, (error: unknown) => {
      if (!(error instanceof ProviderError && error.kind === "cooldown")) setKv(db, foldKey(root), String(at));
      throw error;
    });
    if (!options.config().enabled) return "skipped";
    const markdown = data.markdown.endsWith("\n") ? data.markdown : `${data.markdown}\n`;
    if (existing !== null && markdown.length < existing.length * MIN_KEPT_RATIO) return "rejected";
    try {
      atomicWrite(wishesPath, markdown, { expected: existing });
    } catch (error) {
      // Someone edited the list while the model ran; their edit wins and the cache waits for the next fold.
      if (error instanceof WriteConflictError) return "skipped";
      throw error;
    }
    try {
      if (existing !== null) keepHistory(dir, existing);
    } catch {
      log("chat_wishes.history");
    }
    const after = readFileSync(cachePath, "utf8");
    atomicWrite(cachePath, after.startsWith(batch) ? after.slice(batch.length) : after);
    return "folded";
  }

  /** Works each project's cache into its wish list once the cache is quiet and the interval has passed. */
  async function fold(): Promise<void> {
    if (!options.config().enabled) return;
    for (const { root } of projects()) {
      if (!options.config().enabled) return;
      try {
        if (await foldProject(root) === "rejected") log("chat_wishes.fold_rejected");
      } catch {
        log("chat_wishes.fold");
      }
    }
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

  return { capture, fold, tick, start };
}
