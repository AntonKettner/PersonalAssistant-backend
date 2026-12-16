import { type Database } from "bun:sqlite";
import {
  type T3ThreadRow, type ThreadCategory, type ThreadDetailResponse, type ThreadSendResponse, type ThreadProject, type ThreadsResponse, type ThreadStatus,
  type ThreadSummary, type VoiceTarget, VoiceTargetSchema,
} from "@pa/shared";
import { type CatalogProject } from "../core/catalog";
import { getKv, setKv } from "../core/state";
import { type Settings } from "../core/settings";
import { type Binding, bindRoots, defaultStateDb, threadRoots } from "./binding";
import { SANDBOX_T3_MESSAGE, T3Error, type T3Cli } from "./t3";

export const INDEX_TTL_MS = 30_000;
// `thread list` carries no pending requests, so each refresh probes this many running threads in turn, in the background.
const PENDING_CHECKS = 8;
const PINNED_KEY = "threads.voice_target";
const LAST_KEY = "threads.last_target";
const UNKNOWN_NOTICE = "May have been delivered — check Threads";

export class ThreadsError extends Error {
  constructor(readonly status: 403 | 404 | 409 | 503, message: string) {
    super(message);
  }
}

export function threadStatus(status: string | undefined, pendingRequestCount?: number | null): ThreadStatus {
  if ((pendingRequestCount ?? 0) > 0) return "waiting";
  if (status === "running" || status === "completed" || status === "failed") return status;
  if (status === "error") return "failed";
  return "idle";
}

type IndexEntry = { threads: T3ThreadRow[]; refreshedAt: number };
export type IndexedThread = { row: T3ThreadRow; root: string };
export type TitleMatch = { kind: "match"; thread: IndexedThread } | { kind: "none" } | { kind: "ambiguous"; candidates: string[] };

const CLI_MISSING = "t3 CLI not found";

export const THREADS_MAIN_APP_ONLY = "Threads start from the main app";

export function createThreadService(options: {
  db: Database;
  settings: () => Settings;
  t3: T3Cli;
  homeDir?: string;
  available: () => boolean;
  projects?: () => readonly CatalogProject[];
  /** Runs once the index a started thread lands in has been re-read, so listeners see it. */
  onStarted?: () => void;
  /** A sandboxed backend never starts threads: T3 would register its sandbox folders as projects. */
  startsBlocked?: boolean;
  now?: () => number;
  ttlMs?: number;
}) {
  const { db, t3, homeDir, now = Date.now, ttlMs = INDEX_TTL_MS } = options;
  const index = new Map<string, IndexEntry>();
  const pending = new Map<string, number>();
  let bindings = new Map<string, Binding>();
  let running: boolean | null = null;
  let message: string | null = null;
  let inflight: Promise<void> | null = null;
  let probing: Promise<void> | null = null;
  let cursor = 0;

  const roots = () => threadRoots(options.settings(), homeDir, options.projects?.());
  const rebind = () => {
    bindings = bindRoots(roots().map(({ root }) => root), defaultStateDb(options.settings(), homeDir), homeDir);
    return bindings;
  };
  const boundIds = () => new Set([...bindings.values()].flatMap((b) => b.status === "verified" ? [b.projectId] : []));
  const rootOf = (projectId: string) => [...bindings.values()].find((b) => b.status === "verified" && b.projectId === projectId)?.root;

  async function refreshNow(): Promise<void> {
    rebind();
    if (!options.available()) {
      running = null;
      message = CLI_MISSING;
      return;
    }
    if (message === CLI_MISSING) message = null;
    for (const binding of bindings.values()) {
      if (binding.status !== "verified") continue;
      try {
        const threads = (await t3.background(() => t3.listThreads(binding.projectId))).filter((row) => row.projectId === binding.projectId);
        index.set(binding.projectId, { threads, refreshedAt: now() });
        running = true;
        message = null;
      } catch (error) {
        if (error instanceof T3Error && error.kind === "not_running") {
          running = false;
          message = "T3 Code is not running";
          return;
        }
        message = error instanceof Error ? error.message : "Thread list failed";
      }
    }
    for (const id of index.keys()) if (!boundIds().has(id)) index.delete(id);
    void checkPending();
  }

  // One probe at a time, so a delegation always finds a free CLI slot.
  function checkPending(): Promise<void> {
    probing ??= probePending().finally(() => {
      probing = null;
    });
    return probing;
  }

  async function probePending(): Promise<void> {
    const active = [...index.values()].flatMap((entry) => entry.threads.filter((row) => row.status === "running").map((row) => row.threadId));
    for (const id of pending.keys()) if (!active.includes(id)) pending.delete(id);
    const start = active.length ? cursor % active.length : 0;
    const batch = [...active.slice(start), ...active.slice(0, start)].slice(0, PENDING_CHECKS);
    cursor = start + batch.length;
    for (const id of batch) {
      const shown = await t3.background(() => t3.showThread(id, 1)).catch(() => null);
      if (!shown) continue;
      if (shown.thread.status && shown.thread.status !== "running") pending.delete(id);
      else pending.set(id, shown.thread.pendingRequestCount ?? 0);
    }
  }

  function refresh(): Promise<void> {
    inflight ??= refreshNow().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  const stale = () => [...bindings.values()].some((b) => b.status === "verified" && now() - (index.get(b.projectId)?.refreshedAt ?? 0) >= ttlMs);

  function start(signal: AbortSignal) {
    void refresh();
    const timer = setInterval(() => void refresh(), ttlMs);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  const assignments = () => new Map(db.query<{ thread_id: string; category_id: string }, []>(
    "SELECT thread_id, category_id FROM thread_category_assignments").all().map((row) => [row.thread_id, row.category_id]));

  function summary(row: T3ThreadRow, categories = assignments()): ThreadSummary {
    return {
      id: row.threadId, projectId: row.projectId, title: row.title, status: threadStatus(row.status, row.status === "running" ? pending.get(row.threadId) : 0), link: row.link ?? null,
      createdAt: row.createdAt, updatedAt: row.updatedAt, pinned: row.pinned ?? false, categoryId: categories.get(row.threadId) ?? null,
    };
  }

  function categories(projectId?: string): ThreadCategory[] {
    return db.query<{ id: string; project_id: string; name: string; sort_order: number }, [string | null]>(`SELECT id, project_id, name, sort_order
      FROM thread_categories WHERE ?1 IS NULL OR project_id = ?1 ORDER BY sort_order, name`).all(projectId ?? null)
      .map((row) => ({ id: row.id, projectId: row.project_id, name: row.name, sortOrder: row.sort_order }));
  }

  function indexed(): IndexedThread[] {
    return [...index.entries()].flatMap(([projectId, entry]) => {
      const root = rootOf(projectId);
      return root ? entry.threads.map((row) => ({ row, root })) : [];
    });
  }

  function findThread(threadId: string): IndexedThread | undefined {
    return indexed().find(({ row }) => row.threadId === threadId);
  }

  function readTarget(key: string): VoiceTarget | null {
    try {
      return VoiceTargetSchema.nullable().catch(null).parse(JSON.parse(getKv(db, key) ?? "null"));
    } catch {
      return null;
    }
  }

  function usableTarget(target: VoiceTarget | null): VoiceTarget | null {
    return target && rootOf(target.projectId) === target.root ? target : null;
  }

  async function list(): Promise<ThreadsResponse> {
    const cliAppeared = message === CLI_MISSING && options.available();
    if (bindings.size === 0 || stale() || cliAppeared) await refresh();
    const assigned = assignments();
    const projects: ThreadProject[] = roots().map(({ root, routeId, name }) => {
      const binding = bindings.get(root) ?? { root, status: "missing" as const };
      const projectId = binding.status === "verified" ? binding.projectId : null;
      const entry = projectId ? index.get(projectId) : undefined;
      return {
        root, routeId, name, binding: binding.status, projectId, reason: binding.status === "unverified" ? binding.reason : null,
        threads: (entry?.threads ?? []).map((row) => summary(row, assigned)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        categories: projectId ? categories(projectId) : [], refreshedAt: entry?.refreshedAt ?? null,
      };
    });
    return { available: options.available(), running: running === true, message, projects, voiceTarget: usableTarget(readTarget(PINNED_KEY)) };
  }

  function requireBound(projectId: string | undefined): string {
    const root = projectId ? rootOf(projectId) : undefined;
    if (!root) throw new ThreadsError(409, "Thread belongs to a project that is not bound to a PA root");
    return root;
  }

  async function detail(threadId: string): Promise<ThreadDetailResponse> {
    if (bindings.size === 0) rebind();
    const shown = await t3.showThread(threadId).catch((error: unknown) => {
      throw new ThreadsError(error instanceof T3Error && error.kind === "failed" ? 404 : 503, error instanceof Error ? error.message : "Thread unavailable");
    });
    const cached = findThread(threadId)?.row;
    const projectId = shown.thread.projectId ?? cached?.projectId;
    requireBound(projectId);
    const row: T3ThreadRow = {
      threadId, projectId: projectId ?? "", title: shown.thread.title ?? cached?.title ?? "", link: shown.thread.link ?? cached?.link ?? null,
      status: shown.thread.status ?? cached?.status ?? "idle", createdAt: shown.thread.createdAt ?? cached?.createdAt ?? "",
      updatedAt: shown.thread.updatedAt ?? cached?.updatedAt ?? "", pinned: cached?.pinned ?? false,
    };
    return {
      thread: { ...summary(row), status: threadStatus(row.status, shown.thread.pendingRequestCount) },
      messages: shown.messages.map(({ role, text }) => ({ role, text })),
    };
  }

  // Missing roots are added to T3 on first use, then the binding is re-read.
  async function ensureBound(root: string, signal?: AbortSignal): Promise<string> {
    if (options.startsBlocked) throw new ThreadsError(409, THREADS_MAIN_APP_ONLY);
    let binding = (bindings.size ? bindings : rebind()).get(root) ?? rebind().get(root);
    if (!binding) throw new ThreadsError(404, "Unknown PA root");
    if (binding.status === "missing") {
      await t3.addProject(root, signal);
      binding = rebind().get(root);
    }
    if (binding?.status !== "verified") {
      throw new ThreadsError(409, binding?.status === "unverified" ? `Thread features are off for this folder: ${binding.reason}` : "T3 project binding not found");
    }
    return binding.projectId;
  }

  function titleMatch(query: string): TitleMatch {
    const key = query.trim().toLowerCase();
    const threads = indexed();
    const exact = threads.filter(({ row }) => row.title.trim().toLowerCase() === key);
    const pool = exact.length > 0 ? exact : threads.filter(({ row }) => row.title.toLowerCase().includes(key));
    if (pool.length === 1 && pool[0]) return { kind: "match", thread: pool[0] };
    return pool.length === 0 ? { kind: "none" } : { kind: "ambiguous", candidates: pool.slice(0, 5).map(({ row }) => row.title) };
  }

  function rememberTarget(target: VoiceTarget) {
    setKv(db, LAST_KEY, JSON.stringify(target), now());
  }

  function setVoiceTarget(threadId: string | null): VoiceTarget | null {
    if (threadId === null) {
      db.run("DELETE FROM kv_state WHERE key = ?", [PINNED_KEY]);
      return null;
    }
    const found = findThread(threadId);
    if (!found) throw new ThreadsError(404, "Unknown thread");
    const target = { threadId, projectId: found.row.projectId, root: found.root, title: found.row.title };
    setKv(db, PINNED_KEY, JSON.stringify(target), now());
    return target;
  }

  function createCategory(projectId: string, name: string): ThreadCategory {
    if (!boundIds().has(projectId)) throw new ThreadsError(409, "Project is not bound to a PA root");
    if (categories(projectId).some((category) => category.name.toLowerCase() === name.toLowerCase())) {
      throw new ThreadsError(409, "A category with this name already exists");
    }
    const sortOrder = (db.query<{ next: number }, [string]>("SELECT COALESCE(MAX(sort_order) + 1, 0) AS next FROM thread_categories WHERE project_id = ?")
      .get(projectId)?.next ?? 0);
    const category = { id: crypto.randomUUID(), projectId, name, sortOrder };
    db.run("INSERT INTO thread_categories (id, project_id, name, sort_order) VALUES (?, ?, ?, ?)", [category.id, projectId, name, sortOrder]);
    return category;
  }

  function categoryById(id: string): ThreadCategory {
    const category = categories().find((item) => item.id === id);
    if (!category) throw new ThreadsError(404, "Unknown category");
    return category;
  }

  function updateCategory(id: string, patch: { name?: string; sortOrder?: number }): ThreadCategory {
    const current = categoryById(id);
    const next = { ...current, ...patch };
    if (patch.name && categories(current.projectId).some((c) => c.id !== id && c.name.toLowerCase() === patch.name?.toLowerCase())) {
      throw new ThreadsError(409, "A category with this name already exists");
    }
    db.run("UPDATE thread_categories SET name = ?, sort_order = ? WHERE id = ?", [next.name, next.sortOrder, id]);
    return next;
  }

  function deleteCategory(id: string): void {
    categoryById(id);
    db.transaction(() => {
      db.run("DELETE FROM thread_category_assignments WHERE category_id = ?", [id]);
      db.run("DELETE FROM thread_categories WHERE id = ?", [id]);
    })();
  }

  function assignCategory(threadId: string, categoryId: string | null): void {
    const thread = findThread(threadId);
    if (!thread) throw new ThreadsError(404, "Unknown thread");
    requireBound(thread.row.projectId);
    if (categoryId === null) {
      db.run("DELETE FROM thread_category_assignments WHERE thread_id = ?", [threadId]);
      return;
    }
    if (categoryById(categoryId).projectId !== thread.row.projectId) throw new ThreadsError(409, "Category belongs to another project");
    db.run(`INSERT INTO thread_category_assignments (thread_id, category_id, project_id) VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET category_id = excluded.category_id, project_id = excluded.project_id`,
      [threadId, categoryId, thread.row.projectId]);
  }

  const t3Failure = (error: unknown) => {
    if (error instanceof ThreadsError) return error;
    const kind = error instanceof T3Error ? error.kind : "failed";
    if (kind === "sandboxed") return new ThreadsError(403, SANDBOX_T3_MESSAGE);
    return new ThreadsError(kind === "not_running" || kind === "unavailable" || kind === "timeout" ? 503 : 409, error instanceof Error ? error.message : "T3 call failed");
  };

  async function sendMessage(threadId: string, text: string): Promise<ThreadSendResponse> {
    let found = findThread(threadId);
    if (!found) {
      await refresh();
      found = findThread(threadId);
    }
    if (!found) throw new ThreadsError(404, "Unknown thread");
    requireBound(found.row.projectId);
    try {
      await t3.send(threadId, text);
      return { status: "queued", threadId, message: `Sent to ${found.row.title}` };
    } catch (error) {
      if (error instanceof T3Error && error.submitted) return { status: "unknown", threadId, message: UNKNOWN_NOTICE };
      throw t3Failure(error);
    }
  }

  // A read already under way may have passed the project before the start, so the notice waits for a read begun after it.
  function announceStarted() {
    const before = inflight;
    const after = before ? before.catch(() => {}).then(() => refresh()) : refresh();
    void after.catch(() => {}).finally(() => options.onStarted?.());
  }

  async function startThread(root: string, text: string): Promise<ThreadSendResponse> {
    try {
      const projectId = await ensureBound(root);
      const ack = await t3.start(projectId, text);
      announceStarted();
      return { status: "queued", threadId: ack.threadId, message: "Thread started" };
    } catch (error) {
      if (error instanceof T3Error && error.submitted) {
        announceStarted();
        return { status: "unknown", threadId: null, message: UNKNOWN_NOTICE };
      }
      throw t3Failure(error);
    }
  }

  return {
    sendMessage, startThread, start, refresh, checkPending, list, detail, ensureBound, titleMatch, findThread, requireBound, rootOf, rememberTarget, setVoiceTarget,
    pinnedTarget: () => usableTarget(readTarget(PINNED_KEY)),
    currentTarget: () => usableTarget(readTarget(PINNED_KEY)) ?? usableTarget(readTarget(LAST_KEY)),
    isRunning: () => running,
    categories, createCategory, updateCategory, deleteCategory, assignCategory,
  };
}

export type ThreadService = ReturnType<typeof createThreadService>;
