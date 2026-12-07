import { type Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildChildEnv, MeetingClassificationSchema, type MeetingClassification, type MeetingWaiting, type MeetingsDryRunRequest, type MeetingsDryRunResponse, type MeetingsSyncRequest, type MeetingsSyncResponse, type NoteSyncStatus, ProjectRouteSchema, SynthesisOutputSchema, type TriageKind, toSingleLine } from "@pa/shared";
import { expandHome } from "@pa/shared/paths";
import { z } from "zod";
import { below, createProjectCatalog, projectSummaries, type CatalogProject } from "../../core/catalog";
import { createProjectRegistry, type ProjectRegistry } from "../../core/registry";
import { type Complete, ProviderError, type ProviderRunner } from "../../core/providers";
import { defaultClassification, routeDocument, slugify } from "../../core/router";
import { atomicWrite, PathSafetyError, readText, resolveSafePath } from "../../core/safety";
import { type SettingsStore } from "../../core/settings";
import { getKv, notifyInbox, setKv, type Notify } from "../../core/state";
import { removeAutoProject, scaffoldProject, TriageError } from "../../core/triage";
import { type OpenWhisprNote, type OpenWhisprReader, transcriptHash } from "./db";
import { MeetingOwnershipSchema, removeMeetingFiles, resolveMeetingPaths, RouteChangedError, SynthesisQueue, synthesizeMeeting } from "./executor";
import { renderTranscript } from "./render";

const RETRY_SECONDS = [60, 300, 900];
export const HEARTBEAT_FRESH_MS = 30_000;
export const HEARTBEAT_FILE = "pa-recording-state.json";

type SyncState = {
  note_id: number;
  status: NoteSyncStatus;
  transcript_sha256: string;
  last_seen_change_at: number;
  routed_project_id: string | null;
  routed_root: string | null;
  attempts: number;
  next_retry_at: number | null;
  applied_rev: number | null;
  attempted_rev: number | null;
};

export type PendingTriage = {
  id: string; note_id: number; staged_path: string; kind: TriageKind; filed_project_id: string | null; ownership_json: string | null;
};

const PENDING_COLUMNS = "id, note_id, staged_path, kind, filed_project_id, ownership_json";

type WatcherOptions = {
  db: Database;
  settings: SettingsStore;
  read: OpenWhisprReader;
  providers: ProviderRunner;
  stateDir: string;
  homeDir?: string;
  registry?: ProjectRegistry;
  hasOpenTodoSession?: () => boolean;
  micInUse?: () => Promise<readonly string[] | null>;
  heartbeat?: () => RecordingHeartbeat | null;
  notify?: Notify;
  now?: () => number;
  signal?: AbortSignal;
  log?: (event: "openwhispr.poll" | "openwhispr.worker") => void;
};

const MicStatus = z.object({ activeBundleIds: z.array(z.string()) });

const HeartbeatSchema = z.object({
  meeting: z.object({ noteId: z.union([z.number(), z.string()]), sessionId: z.union([z.number(), z.string()]), state: z.string() }).nullable(),
  rollingCache: z.unknown().optional(),
  bundleId: z.string().min(1),
  pid: z.number().int().optional(),
  updatedAt: z.union([z.number(), z.string()]),
});
export type RecordingHeartbeat = z.infer<typeof HeartbeatSchema>;

// The app's own heartbeat (written every 5 s while a meeting records/drains or the rolling cache runs).
export function readHeartbeat(dbPath: string, homeDir?: string): RecordingHeartbeat | null {
  try {
    const path = join(dirname(expandHome(dbPath, homeDir)), HEARTBEAT_FILE);
    return HeartbeatSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data ?? null;
  } catch {
    return null;
  }
}

export function heartbeatFresh(beat: RecordingHeartbeat | null, now: number): beat is RecordingHeartbeat {
  if (!beat) return false;
  const at = typeof beat.updatedAt === "number" ? beat.updatedAt : Date.parse(beat.updatedAt);
  return Number.isFinite(at) && now - at < HEARTBEAT_FRESH_MS && at - now < HEARTBEAT_FRESH_MS;
}

export async function activeMicBundleIds(signal?: AbortSignal): Promise<readonly string[] | null> {
  const helper = [process.env.PA_MACOS_HELPER, join(dirname(process.execPath), "macos-helper"),
    join(import.meta.dir, "../../../../native/bin/macos-helper")].find((path) => path && existsSync(path)) ?? Bun.which("macos-helper");
  if (!helper) return null;
  try {
    const child = Bun.spawn({
      cmd: [helper, "mic-in-use"], env: buildChildEnv(), stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 3000, killSignal: "SIGKILL", signal,
    });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? MicStatus.parse(JSON.parse(text)).activeBundleIds : null;
  } catch {
    return null;
  }
}

const AutoProject = z.object({ root: z.string(), route: ProjectRouteSchema, classification: MeetingClassificationSchema });
const FiledProject = AutoProject.extend({ ownership: MeetingOwnershipSchema });
const autoKey = (noteId: number) => `openwhispr_auto_project:${noteId}`;
const ownershipKey = (noteId: number) => `openwhispr_ownership:${noteId}`;

function parseStored<T>(schema: z.ZodType<T>, json: string | null | undefined) {
  try {
    return schema.safeParse(JSON.parse(json ?? "null")).data;
  } catch {
    return undefined;
  }
}

const ReplayEntry = z.object({
  sha: z.string(),
  routeId: z.string(),
  output: SynthesisOutputSchema,
  pendingTodos: z.array(z.string()).optional(),
  pendingTodosSha: z.string().optional(),
  pendingTodosPath: z.string().optional(),
  pendingAdds: z.record(z.string(), z.string()).optional(),
});

export type OwnershipScope = {
  projectId: string;
  projectRoot: string;
  absPath: string;
  isTodoTarget?: boolean;
};

const sameRootPath = (a: string, b: string) => (process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b);

function matchesProjectOrAlias(
  db: Database,
  storedId: string | null | undefined,
  storedRoot: string | null | undefined,
  scope: OwnershipScope,
): boolean {
  if (!storedId) return false;
  if (storedId === scope.projectId && (!storedRoot || sameRootPath(storedRoot, scope.projectRoot))) return true;
  try {
    const rows = db
      .query<{ root: string }, [string, string]>("SELECT root FROM project_alias WHERE id = ? AND project_id = ?")
      .all(storedId, scope.projectId);
    if (rows.length > 0) {
      return !storedRoot || sameRootPath(storedRoot, scope.projectRoot) || rows.some((row) => sameRootPath(storedRoot, row.root));
    }
  } catch {
    // Minimal test DBs without project_alias fall back to direct comparison.
  }
  return false;
}

function matchesNoteRoute(
  db: Database,
  noteId: number,
  scope: OwnershipScope,
  ownership?: { projectId?: string; projectRoot?: string },
): boolean {
  if (ownership?.projectId || ownership?.projectRoot) {
    return matchesProjectOrAlias(db, ownership.projectId, ownership.projectRoot, scope);
  }
  try {
    const row = db
      .query<{ routed_project_id: string | null; routed_root: string | null }, [number]>(
        "SELECT routed_project_id, routed_root FROM note_sync_state WHERE note_id = ?",
      )
      .get(noteId);
    if (!row) return true;
    if (!row.routed_project_id) return false;
    return matchesProjectOrAlias(db, row.routed_project_id, row.routed_root, scope);
  } catch {
    return true;
  }
}

// Reads all known todo ownership tokens for `noteId` scoped to `scope` (when given) across kv_state, pending replay, and triage items.
export function readNoteOwnedTodoTokens(db: Database, noteId: number, scope?: OwnershipScope): string[] | undefined {
  const parsedOwned = parseStored(MeetingOwnershipSchema, getKv(db, ownershipKey(noteId)));
  const ownedMatches =
    parsedOwned !== undefined &&
    (!scope ||
      (matchesNoteRoute(db, noteId, scope, parsedOwned) &&
        (parsedOwned.todosPath ? parsedOwned.todosPath === scope.absPath : scope.isTodoTarget !== false)));
  const owned = ownedMatches ? parsedOwned.todos : undefined;

  const parsedReplay = parseStored(ReplayEntry, getKv(db, `openwhispr_synthesis:${noteId}`));
  const pendingMatches =
    parsedReplay?.pendingTodos !== undefined &&
    (!scope ||
      (matchesProjectOrAlias(db, parsedReplay.routeId, undefined, scope) &&
        (parsedReplay.pendingTodosPath ? parsedReplay.pendingTodosPath === scope.absPath : scope.isTodoTarget !== false)));
  const pending = pendingMatches ? parsedReplay.pendingTodos : undefined;

  const triageRow = db
    .query<{ ownership_json: string | null }, [number]>(
      "SELECT ownership_json FROM triage_items WHERE note_id = ? AND status = 'pending' AND ownership_json IS NOT NULL",
    )
    .get(noteId);
  const parsedTriage = parseStored(FiledProject, triageRow?.ownership_json);
  const triageMatches =
    parsedTriage !== undefined &&
    (!scope ||
      (matchesProjectOrAlias(db, parsedTriage.route.id, parsedTriage.root, scope) &&
        (parsedTriage.ownership.todosPath
          ? parsedTriage.ownership.todosPath === scope.absPath
          : join(parsedTriage.root, parsedTriage.route.todos_path) === scope.absPath)));
  const triageOwned = triageMatches ? parsedTriage.ownership.todos : undefined;

  if (owned === undefined && pending === undefined && triageOwned === undefined) return undefined;
  return [...new Set([...(owned ?? []), ...(pending ?? []), ...(triageOwned ?? [])])];
}

// Applies adoption ownership revocations/promotions scoped to `scope` (when given) across kv_state, pending replay, and triage items.
export function applyNoteOwnershipUpdates(
  db: Database,
  updates: readonly { noteId: number; revoke: readonly string[]; replace: readonly { from: string; to: string }[] }[],
  now: () => number = Date.now,
  scope?: OwnershipScope,
): void {
  const patchList = (list: unknown, revoke: ReadonlySet<string>, replace: ReadonlyMap<string, string>): string[] | null => {
    if (!Array.isArray(list)) return null;
    const next = [...new Set(
      list
        .filter((t): t is string => typeof t === "string" && !revoke.has(t))
        .map((t) => replace.get(t) ?? t),
    )];
    return JSON.stringify(next) === JSON.stringify(list) ? null : next;
  };
  const patchKv = (key: string, field: "todos" | "pendingTodos", revoke: ReadonlySet<string>, replace: ReadonlyMap<string, string>) => {
    const raw = getKv(db, key);
    if (!raw) return;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const next = patchList(obj[field], revoke, replace);
      if (!next) return;
      obj[field] = next;
      setKv(db, key, JSON.stringify(obj), now());
    } catch {
      // Ignore malformed kv_state entries.
    }
  };
  for (const u of updates) {
    const revoke = new Set(u.revoke);
    const replace = new Map(u.replace.map((r) => [r.from, r.to]));
    const parsedOwned = parseStored(MeetingOwnershipSchema, getKv(db, ownershipKey(u.noteId)));
    if (
      parsedOwned &&
      (!scope ||
        (matchesNoteRoute(db, u.noteId, scope, parsedOwned) &&
          (parsedOwned.todosPath ? parsedOwned.todosPath === scope.absPath : scope.isTodoTarget !== false)))
    ) {
      patchKv(ownershipKey(u.noteId), "todos", revoke, replace);
    }
    const parsedReplay = parseStored(ReplayEntry, getKv(db, `openwhispr_synthesis:${u.noteId}`));
    if (
      parsedReplay?.pendingTodos &&
      (!scope ||
        (matchesProjectOrAlias(db, parsedReplay.routeId, undefined, scope) &&
          (parsedReplay.pendingTodosPath ? parsedReplay.pendingTodosPath === scope.absPath : scope.isTodoTarget !== false)))
    ) {
      patchKv(`openwhispr_synthesis:${u.noteId}`, "pendingTodos", revoke, replace);
    }
    const rows = db
      .query<{ id: string; ownership_json: string }, [number]>(
        "SELECT id, ownership_json FROM triage_items WHERE note_id = ? AND status = 'pending' AND ownership_json IS NOT NULL",
      )
      .all(u.noteId);
    for (const row of rows) {
      try {
        const parsedTriage = parseStored(FiledProject, row.ownership_json);
        if (
          scope &&
          (!parsedTriage ||
            !(
              matchesProjectOrAlias(db, parsedTriage.route.id, parsedTriage.root, scope) &&
              (parsedTriage.ownership.todosPath
                ? parsedTriage.ownership.todosPath === scope.absPath
                : join(parsedTriage.root, parsedTriage.route.todos_path) === scope.absPath)
            ))
        ) {
          continue;
        }
        const obj = JSON.parse(row.ownership_json) as { ownership?: { todos?: unknown } };
        const next = patchList(obj.ownership?.todos, revoke, replace);
        if (!next || !obj.ownership) continue;
        obj.ownership.todos = next;
        db.run("UPDATE triage_items SET ownership_json = ? WHERE id = ?", [JSON.stringify(obj), row.id]);
      } catch {
        // Ignore malformed triage ownership_json entries.
      }
    }
  }
}

export class DryRunError extends Error {}

export function createOpenWhisprWatcher(options: WatcherOptions) {
  const { db, settings: store, read, providers, homeDir, notify, signal, now = Date.now } = options;
  const settings = store.get;
  const inboxDir = join(options.stateDir, "inbox");
  const backupDir = join(options.stateDir, "backups");
  const micInUse = options.micInUse ?? (() => activeMicBundleIds(signal));
  const heartbeat = options.heartbeat ?? (() => readHeartbeat(settings().config.openwhispr.db_path, homeDir));
  const claimed = new Set<number>();
  const working = new Set<number>();
  const queue = new SynthesisQueue();
  const registry = options.registry ?? createProjectRegistry({ db, settings, homeDir, now });
  const projects = createProjectCatalog(registry);
  const queryState = db.query<SyncState, [number]>(`SELECT note_id, status, transcript_sha256, last_seen_change_at,
    routed_project_id, routed_root, attempts, next_retry_at, applied_rev, attempted_rev FROM note_sync_state WHERE note_id = ?`);
  const pendingFor = db.query<PendingTriage, [number]>(`SELECT ${PENDING_COLUMNS} FROM triage_items
    WHERE note_id = ? AND status = 'pending'`);
  const stagedFor = db.query<{ staged_path: string }, [number]>("SELECT staged_path FROM triage_items WHERE note_id = ?");
  const pendingById = db.query<PendingTriage, [string]>(`SELECT ${PENDING_COLUMNS} FROM triage_items
    WHERE id = ? AND status = 'pending'`);
  const insert = db.query(`INSERT INTO note_sync_state
    (note_id, space_id, account_id, title, note_created_at, status, transcript_sha256, last_seen_change_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  function changed(noteId: number): void {
    const status = queryState.get(noteId)?.status;
    if (status) notify?.({ type: "meeting.updated", noteId, status, sorting: working.has(noteId) });
  }

  function removeStaged(path: string): void {
    if (!path) return;
    rmSync(resolveSafePath(path, inboxDir, [options.stateDir]), { force: true });
  }

  function replayFor(noteId: number, sha: string, routeId: string, selectedId?: string) {
    const key = `openwhispr_synthesis:${noteId}`;
    const readEntryByRoute = () => {
      const entry = parseStored(ReplayEntry, getKv(db, key));
      if (!entry) return undefined;
      return entry.routeId === routeId || (selectedId !== undefined && entry.routeId === selectedId) ? entry : undefined;
    };
    const readEntry = () => {
      const entry = readEntryByRoute();
      return entry?.sha === sha ? entry : undefined;
    };
    return {
      load: () => readEntry()?.output,
      loadPendingTodos: () => {
        const entry = readEntryByRoute();
        return entry?.pendingTodos
          ? { todos: entry.pendingTodos, sha: entry.pendingTodosSha, path: entry.pendingTodosPath, adds: entry.pendingAdds }
          : undefined;
      },
      save: (output: z.infer<typeof SynthesisOutputSchema>) => {
        const existing = readEntryByRoute();
        setKv(
          db,
          key,
          JSON.stringify({
            sha,
            routeId,
            output,
            ...(existing?.pendingTodos ? { pendingTodos: existing.pendingTodos } : {}),
            ...(existing?.pendingTodosSha ? { pendingTodosSha: existing.pendingTodosSha } : {}),
            ...(existing?.pendingTodosPath ? { pendingTodosPath: existing.pendingTodosPath } : {}),
            ...(existing?.pendingAdds ? { pendingAdds: existing.pendingAdds } : {}),
          }),
          now(),
        );
      },
      savePendingTodos: (
        pendingTodos: readonly string[],
        pendingTodosSha: string,
        pendingTodosPath?: string,
        pendingAdds?: Record<string, string>,
      ) => {
        const current = readEntry() ?? readEntryByRoute();
        if (!current) return;
        const samePath = !current.pendingTodosPath || !pendingTodosPath || current.pendingTodosPath === pendingTodosPath;
        const merged = [...new Set([...(samePath ? (current.pendingTodos ?? []) : []), ...pendingTodos])];
        const mergedAdds = { ...(samePath ? (current.pendingAdds ?? {}) : {}), ...(pendingAdds ?? {}) };
        const { pendingAdds: _pa, ...base } = current;
        setKv(
          db,
          key,
          JSON.stringify({
            ...base,
            pendingTodos: merged,
            pendingTodosSha,
            ...(pendingTodosPath ? { pendingTodosPath } : {}),
            ...(Object.keys(mergedAdds).length > 0 ? { pendingAdds: mergedAdds } : {}),
          }),
          now(),
        );
      },
      restorePendingTodos: (
        prev: { todos: readonly string[]; sha?: string; path?: string; adds?: Record<string, string> } | undefined,
      ) => {
        const current = readEntry() ?? readEntryByRoute();
        if (!current) return;
        const { pendingTodos: _pt, pendingTodosSha: _ps, pendingTodosPath: _pp, pendingAdds: _pa, ...base } = current;
        setKv(
          db,
          key,
          JSON.stringify({
            ...base,
            ...(prev?.todos ? { pendingTodos: [...prev.todos] } : {}),
            ...(prev?.sha ? { pendingTodosSha: prev.sha } : {}),
            ...(prev?.path ? { pendingTodosPath: prev.path } : {}),
            ...(prev?.adds ? { pendingAdds: prev.adds } : {}),
          }),
          now(),
        );
      },
      clear: () => db.run("DELETE FROM kv_state WHERE key = ?", [key]),
    };
  }

  function stage(note: OpenWhisprNote, classification: MeetingClassification, reason = classification.reason): void {
    const existing = pendingFor.get(note.id);
    if (existing?.kind === "review_new_project") {
      db.run("UPDATE note_sync_state SET status = 'done', attempted_rev = ?, updated_at = ? WHERE note_id = ?",
        [note.session?.publishedRev ?? null, now(), note.id]);
      return;
    }
    const id = existing?.id ?? crypto.randomUUID();
    const path = resolveSafePath(join(inboxDir, `${id}.md`), inboxDir, [options.stateDir]);
    const rendered = renderTranscript(note, settings().config.self_label, queryState.get(note.id)?.routed_project_id ?? null, classification.participants);
    atomicWrite(path, rendered.markdown);
    const time = now();
    db.transaction(() => {
      db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at, confidence)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        ON CONFLICT(note_id) WHERE status = 'pending' DO UPDATE SET staged_path = excluded.staged_path,
        summary = excluded.summary, suggested_new_folder_slug = excluded.suggested_new_folder_slug,
        candidates_json = excluded.candidates_json, reason = excluded.reason, confidence = excluded.confidence`,
        [id, note.id, path, toSingleLine(classification.one_line_summary, 400),
          classification.suggested_new_folder_slug, JSON.stringify(classification.candidate_project_ids), toSingleLine(reason, 400), time, classification.confidence]);
      db.run("UPDATE note_sync_state SET status = 'needs_triage', updated_at = ? WHERE note_id = ?", [time, note.id]);
    })();
    notifyInbox(db, notify);
  }

  function observe(note: OpenWhisprNote, seed: boolean, time: number): SyncState | null {
    const hash = transcriptHash(note);
    const state = queryState.get(note.id);
    const lastRev = Math.max(state?.applied_rev ?? 0, state?.attempted_rev ?? 0);
    const republished = (state?.status === "done" || state?.status === "failed") && note.session !== null && note.session.publishedRev > lastRev;
    if (!state) {
      insert.run(note.id, note.space_id, note.account_id, note.title, note.created_at, seed && note.session === null ? "preexisting" : "active", hash, time, time);
    } else if (republished) {
      db.run(`UPDATE note_sync_state SET status = 'active', transcript_sha256 = ?, last_seen_change_at = ?, attempts = 0,
        next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE note_id = ?`, [hash, time, time, note.id]);
      if (state.status === "failed") notifyInbox(db, notify);
    } else if (state.transcript_sha256 !== hash) {
      if (state.status === "needs_triage") {
        const pending = pendingFor.get(note.id);
        if (pending?.staged_path) {
          const path = resolveSafePath(pending.staged_path, inboxDir, [options.stateDir]);
          atomicWrite(path, renderTranscript(note, settings().config.self_label, state.routed_project_id).markdown);
          notifyInbox(db, notify);
        }
      }
      if (state.status === "active") {
        db.run(`UPDATE note_sync_state SET transcript_sha256 = ?, last_seen_change_at = ?,
          attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE note_id = ?`, [hash, time, time, note.id]);
      } else {
        db.run("UPDATE note_sync_state SET transcript_sha256 = ? WHERE note_id = ?", [hash, note.id]);
      }
    }
    if (state) db.run("UPDATE note_sync_state SET title = ? WHERE note_id = ? AND title IS NOT ?", [note.title, note.id, note.title]);
    if (!state || republished) changed(note.id);
    return queryState.get(note.id);
  }

  function recordError(noteId: number, state: SyncState, error: unknown, rev: number | null): void {
    const kind = error instanceof ProviderError ? error.kind : "apply_failed";
    if (kind === "cancelled" || signal?.aborted) return;
    const time = now();
    if (kind === "cooldown" || kind === "quota") {
      const retryAt = error instanceof ProviderError ? error.retryAt : undefined;
      db.run("UPDATE note_sync_state SET next_retry_at = ?, updated_at = ? WHERE note_id = ?", [retryAt ?? time, time, noteId]);
      return;
    }
    const attempts = state.attempts + 1;
    const failed = attempts >= settings().config.openwhispr.max_attempts;
    const delay = RETRY_SECONDS[attempts - 1] ?? 900;
    db.run(`UPDATE note_sync_state SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?, attempted_rev = ?
      WHERE note_id = ?`, [failed ? "failed" : "active", attempts, failed ? null : time + delay * 1000, kind, time,
      failed ? rev : state.attempted_rev, noteId]);
    if (failed) notifyInbox(db, notify);
  }

  function eligible(note: OpenWhisprNote, state: SyncState, explicit: boolean, triage = false): boolean {
    if (note.session !== null && !note.session.finalized) return false;
    if ((!triage && state.status !== "active") || !settings().config.openwhispr.enabled || signal?.aborted || (state.next_retry_at ?? 0) > now() || providers.untrustedReadyAt() > now()) return false;
    const { config } = settings();
    return explicit || (now() - state.last_seen_change_at >= config.openwhispr.quiet_window_sec * 1000 &&
      renderTranscript(note, config.self_label, null).wordCount >= config.openwhispr.min_words);
  }

  function readNote(noteId: number): OpenWhisprNote | undefined {
    return read(noteId)?.notes[0];
  }

  type Filing = { item: PendingTriage; project: CatalogProject } & (
    { action: "attach" | "new_project" } | { action: "merge"; filed: z.infer<typeof FiledProject> }
  );

  function classify(note: OpenWhisprNote, projects: readonly CatalogProject[], config: ReturnType<typeof settings>["config"], complete: Complete) {
    return routeDocument({
      title: note.title, content: note.content, folder: note.folder_name,
      transcript: renderTranscript(note, config.self_label, null).body,
    }, projects.map(({ route }) => route), config, complete, homeDir);
  }

  function schedule(noteId: number, explicit = false, filing?: Filing): Promise<NoteSyncStatus | undefined> {
    if (claimed.has(noteId) || signal?.aborted) return Promise.resolve(undefined);
    claimed.add(noteId);
    return queue.run(async () => {
      const note = readNote(noteId);
      const state = queryState.get(noteId);
      const idleStatus = filing ? undefined : state?.status;
      if (!note || !state || transcriptHash(note) !== state.transcript_sha256 || !eligible(note, state, explicit, filing !== undefined)) return idleStatus;
      const beat = heartbeat();
      const fresh = heartbeatFresh(beat, now());
      if (fresh && beat.meeting !== null) return idleStatus;
      const mic = await micInUse();
      const ownBundle = fresh ? beat.bundleId : null;
      if (mic === null || mic.some((id) => id !== ownBundle && settings().config.openwhispr.bundle_ids.includes(id)) || signal?.aborted) return idleStatus;

      working.add(noteId);
      changed(noteId);
      const { config } = settings();
      const catalog = projects();
      const stillCurrent = () => {
        if (signal?.aborted || !settings().config.openwhispr.enabled || queryState.get(noteId)?.transcript_sha256 !== state.transcript_sha256) return false;
        const live = readNote(noteId);
        return live !== undefined && transcriptHash(live) === state.transcript_sha256 && (live.session?.finalized ?? true) &&
          live.session?.publishedRev === note.session?.publishedRev;
      };
      const pending = pendingFor.get(noteId);
      const filed = parseStored(FiledProject, pending?.ownership_json);
      let auto = filing ? undefined : parseStored(AutoProject, getKv(db, autoKey(noteId)));
      const merge = filing?.action === "merge" ? filing : undefined;
      const selectedId = state.routed_project_id ?? auto?.route.id;
      const selectedRoot = state.routed_root ?? auto?.root;
      let project = filing?.project ?? (selectedId ? registry.resolve(selectedId, selectedRoot, true) : undefined);
      let classification = filed?.classification ?? auto?.classification ??
        defaultClassification(note.title, filing?.project.route.id ?? state.routed_project_id, "Previously selected project");
      try {
        if (!stillCurrent()) return idleStatus;
        if (!project && selectedId) throw new PathSafetyError("The selected project is no longer available");
        if (!project) {
          const routed = await classify(note, catalog, config, providers.complete);
          if (!stillCurrent()) return "active";
          classification = routed.classification;
          const matched = catalog.find(({ route }) => route === routed.route);
          project = matched ? registry.resolve(matched.route.id, matched.root, true) : undefined;
          if (routed.decision === "new_project") {
            try {
              const name = slugify(classification.suggested_new_folder_slug, "project");
              const created = await scaffoldProject({ settings: store, registry, noteId,
                name, parent: "privat", unique: true, homeDir });
              auto = { root: created.root, route: created.route, classification };
              setKv(db, autoKey(noteId), JSON.stringify(auto), now());
              project = created;
            } catch {
              stage(note, classification, "Could not create the suggested project");
              return "needs_triage";
            }
          }
        }
        if (!project) {
          stage(note, classification);
          return "needs_triage";
        }
        const runSynthesis = async (target: CatalogProject) => {
          const { route, root, source, mapRevision, effectiveMap } = target;
          const validateRoute = async () => {
            await store.reload();
            const live = registry.resolve(route.id, root, true);
            if (!live) throw new PathSafetyError("The selected project is no longer available");
            if (live.source !== source || live.root !== root || live.mapRevision !== mapRevision || JSON.stringify(live.route) !== JSON.stringify(route)) {
              throw new RouteChangedError("The selected project map changed during synthesis");
            }
          };
          if (!filing && !state.routed_project_id) db.run("UPDATE note_sync_state SET routed_project_id = ?, routed_root = ? WHERE note_id = ?", [route.id, root, noteId]);
          const replay = replayFor(noteId, state.transcript_sha256, route.id, !filing ? selectedId : undefined);
          const sameProject = (storedId: string | null | undefined, storedRoot: string | null | undefined): boolean => {
            if (!storedId) return false;
            if (storedId === route.id && (!storedRoot || storedRoot === root)) return true;
            // Resolve historical project aliases through the registry so renamed projects keep ownership.
            const resolved = registry.resolve(storedId, storedRoot ?? undefined, false);
            return Boolean(resolved && resolved.route.id === route.id && resolved.root === root);
          };
          const readLiveStoredOwnership = (targetTodosPath?: string) => {
            if (merge) return undefined;
            const liveTriage = parseStored(FiledProject, pendingFor.get(noteId)?.ownership_json);
            let chosen: z.infer<typeof MeetingOwnershipSchema> | undefined;
            if (liveTriage && sameProject(liveTriage.route.id, liveTriage.root)) {
              chosen = liveTriage.ownership;
            } else {
              const kvOwned = parseStored(MeetingOwnershipSchema, getKv(db, ownershipKey(noteId)));
              if (kvOwned) {
                const routeMatches =
                  kvOwned.projectId || kvOwned.projectRoot
                    ? sameProject(kvOwned.projectId, kvOwned.projectRoot)
                    : sameProject(state.routed_project_id, state.routed_root);
                if (routeMatches) chosen = kvOwned;
              }
            }
            if (!chosen) return undefined;
            const chosenTodosPath =
              liveTriage && chosen === liveTriage.ownership
                ? (chosen.todosPath ?? join(liveTriage.root, liveTriage.route.todos_path))
                : chosen.todosPath;
            const normalized = chosenTodosPath && !chosen.todosPath ? { ...chosen, todosPath: chosenTodosPath } : chosen;
            if (chosenTodosPath && targetTodosPath && chosenTodosPath !== targetTodosPath) {
              return { ...normalized, todos: [] };
            }
            // For pathless legacy KV ownership, withhold destructive tokens if another mapped/default to-do file still holds them.
            if (!chosenTodosPath && targetTodosPath && chosen.todos.length > 0) {
              const otherPaths = new Set<string>();
              for (const entry of effectiveMap?.todos ?? []) {
                if (entry.absPath && entry.absPath !== targetTodosPath) otherPaths.add(entry.absPath);
              }
              if (root) {
                for (const defRel of [".todos/README.md", ".personal-assistant/todos.md"]) {
                  const candidate = join(root, defRel);
                  if (candidate !== targetTodosPath) otherPaths.add(candidate);
                }
              }
              const exactLegacyMarker = new RegExp(`<!--\\s*pa:n${noteId}\\s*-->`);
              const exactIdMarker = new RegExp(`<!--\\s*pa\\s+id=[0-9a-f]{8}\\s+n=${noteId}\\s*-->`);
              for (const other of otherPaths) {
                try {
                  const text = readText(other);
                  if (text && (exactLegacyMarker.test(text) || exactIdMarker.test(text))) {
                    return { ...normalized, todos: [] };
                  }
                } catch {
                  // Ignore unreadable sibling files.
                }
              }
            }
            return normalized;
          };
          const storedOwnership = readLiveStoredOwnership();
          return {
            replay,
            paths: await synthesizeMeeting({
              note, route, classification, config: settings().config, complete: providers.complete, backupDir, homeDir, stillCurrent, replay,
              discovered: source === "discovered", effectiveMap, isFileAllowed: (rel) => registry.isFileWriteAllowed(route.id, rel),
              hasOpenTodoSession: options.hasOpenTodoSession,
              ownedTokensForNote: (id, scope) => readNoteOwnedTodoTokens(db, id, scope),
              onOwnershipUpdate: (updates, scope) => applyNoteOwnershipUpdates(db, updates, now, scope),
              loadOwnershipTodos: (targetTodosPath) => readLiveStoredOwnership(targetTodosPath)?.todos,
              validateRoute, ownership: storedOwnership,
            }),
          };
        };
        let activeProject = project;
        let result: Awaited<ReturnType<typeof runSynthesis>>;
        try {
          result = await runSynthesis(activeProject);
        } catch (error) {
          if (error instanceof RouteChangedError && filing) {
            const refreshed = registry.resolve(activeProject.route.id, activeProject.root, true);
            if (!refreshed) throw new PathSafetyError("The selected project is no longer available");
            activeProject = refreshed;
            result = await runSynthesis(activeProject);
          } else {
            throw error;
          }
        }
        const { route, root } = activeProject;
        const { replay, paths } = result;
        if (!paths) return idleStatus;
        const staged = stagedFor.all(noteId);
        const review = merge ? undefined : auto ?? filed;
        const liveMergeFiled = merge ? parseStored(FiledProject, pendingFor.get(noteId)?.ownership_json) ?? merge.filed : undefined;
        const changedInbox = db.transaction(() => {
          replay.clear();
          db.run("DELETE FROM kv_state WHERE key = ?", [autoKey(noteId)]);
          setKv(db, ownershipKey(noteId), JSON.stringify(paths.ownership), now());
          db.run(`UPDATE note_sync_state SET status = 'done', routed_project_id = ?, routed_root = ?, applied_sha256 = ?,
            raw_output_path = ?, note_output_path = ?, attempts = 0, next_retry_at = NULL, last_error = NULL, applied_rev = ?, updated_at = ?
            WHERE note_id = ?`, [route.id, root, state.transcript_sha256, paths.raw, paths.note, note.session?.publishedRev ?? null, now(), noteId]);
          if (filing) {
            db.run(`UPDATE triage_items SET status = 'resolved', resolved_action = ?, resolved_project_id = ?, resolved_at = ?
              WHERE id = ?`, [filing.action, route.id, now(), filing.item.id]);
            return true;
          }
          if (review && review.route.id === route.id && review.root === root) {
            const saved = { ...review, route, ownership: paths.ownership };
            db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason,
              status, created_at, kind, confidence, filed_project_id, ownership_json)
              VALUES (?, ?, '', ?, ?, ?, ?, 'pending', ?, 'review_new_project', ?, ?, ?)
              ON CONFLICT(note_id) WHERE status = 'pending' DO UPDATE SET staged_path = '', kind = excluded.kind,
              summary = excluded.summary, suggested_new_folder_slug = excluded.suggested_new_folder_slug,
              candidates_json = excluded.candidates_json, reason = excluded.reason, confidence = excluded.confidence,
              filed_project_id = excluded.filed_project_id, ownership_json = excluded.ownership_json`,
            [pending?.id ?? crypto.randomUUID(), noteId, toSingleLine(classification.one_line_summary, 400),
              classification.suggested_new_folder_slug, JSON.stringify(classification.candidate_project_ids),
              toSingleLine(classification.reason, 400), now(), classification.confidence, route.id, JSON.stringify(saved)]);
            return true;
          }
          return db.run("DELETE FROM triage_items WHERE note_id = ? AND status = 'pending'", [noteId]).changes > 0;
        })();
        for (const { staged_path } of staged) {
          try {
            removeStaged(staged_path);
          } catch {
            options.log?.("openwhispr.worker");
          }
        }
        if (changedInbox) notifyInbox(db, notify);
        if (merge && liveMergeFiled) {
          const original = liveMergeFiled;
          const childProjects = registry.list(true).filter((entry) => entry.id !== original.route.id && below(entry.root, original.root));
          const createdBackups = removeMeetingFiles({ noteId, route: original.route, root: original.root, config: settings().config,
            ownership: original.ownership, homeDir, keepPaths: [paths.raw, paths.note, paths.todos, paths.timeline],
            childProjects, isFileAllowed: (rel) => registry.isFileWriteAllowed(original.route.id, rel), backupDir });
          const prevBackups = (original.ownership.backups ?? []).filter((b): b is { path: string; sha256: string } => typeof b !== "string");
          const ownedBackups = [...new Map([...prevBackups, ...createdBackups].map((b) => [b.path, b])).values()];
          await removeAutoProject(store, registry, original, homeDir, "privat", ownedBackups).catch(() => options.log?.("openwhispr.worker"));
        }
        return "done";
      } catch (error) {
        if (error instanceof RouteChangedError) {
          if (merge) throw new TriageError("Could not merge the meeting. The review is still pending");
          if (filing) throw new TriageError("The project map changed while filing. Please try again");
          db.run("UPDATE note_sync_state SET status = 'active', next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE note_id = ?", [now(), noteId]);
          return "active";
        }
        if (merge) throw new TriageError("Could not merge the meeting. The review is still pending");
        if (filing) {
          if (error instanceof PathSafetyError) throw error;
          throw new TriageError("Could not file the meeting. The Inbox item is still pending");
        }
        if (!stillCurrent()) return "active";
        if (error instanceof PathSafetyError && pendingFor.get(noteId)?.kind !== "review_new_project") {
          stage(note, classification, error.message);
          return "needs_triage";
        }
        recordError(noteId, state, error, note.session?.publishedRev ?? null);
        return queryState.get(noteId)?.status;
      }
    }).finally(() => {
      claimed.delete(noteId);
      const wasWorking = working.delete(noteId);
      if (wasWorking) changed(noteId);
    });
  }

  function poll(): void {
    if (!settings().config.openwhispr.enabled || signal?.aborted) return;
    const snapshot = read();
    if (!snapshot) return;
    const time = now();
    const ready = db.transaction(() => {
      const unseeded = new Set(snapshot.folders.filter(({ id }) => getKv(db, `openwhispr_seeded_folder:${id}`) === null).map(({ id }) => id));
      const readyIds: number[] = [];
      for (const note of snapshot.notes) {
        const state = observe(note, unseeded.has(note.folder_id), time);
        if (state && eligible(note, state, false)) readyIds.push(note.id);
      }
      for (const id of unseeded) setKv(db, `openwhispr_seeded_folder:${id}`, "1", time);
      return readyIds;
    })();
    for (const noteId of ready) void schedule(noteId).catch(() => options.log?.("openwhispr.worker"));
  }

  function reactivate(noteId: number): void {
    db.run(`UPDATE note_sync_state SET status = 'active', attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = ?
      WHERE note_id = ?`, [now(), noteId]);
  }

  async function retry(noteId: number) {
    if (!settings().config.openwhispr.enabled || claimed.has(noteId)) return queryState.get(noteId)?.status;
    const note = readNote(noteId);
    const existing = queryState.get(noteId);
    if (!note || (existing?.status !== "active" && existing?.status !== "failed")) return existing?.status;
    observe(note, false, now());
    reactivate(noteId);
    if (existing.status === "failed") notifyInbox(db, notify);
    return schedule(noteId, true);
  }

  async function sync(request: MeetingsSyncRequest): Promise<MeetingsSyncResponse> {
    const notes = settings().config.openwhispr.enabled
      ? read(request.noteId, request.dryRun ? { routes: registry.previewCatalog().map(({ route }) => route) } : undefined)?.notes ?? []
      : [];
    const response: MeetingsSyncResponse = { scanned: notes.length, processed: [], triage: [], skipped: [] };
    const work = notes.map(async (note) => {
      const existing = queryState.get(note.id);
      const accepted = !existing || existing.status === "active" ||
        (existing.status === "preexisting" && request.noteId === note.id) || (existing.status === "done" && request.forceResync);
      if (!accepted || request.dryRun || claimed.has(note.id)) return { id: note.id, status: undefined };
      observe(note, false, now());
      reactivate(note.id);
      return { id: note.id, status: await schedule(note.id, true) };
    });
    for (const { id, status } of await Promise.all(work)) {
      if (status === "done") response.processed.push(id);
      else if (status === "needs_triage") response.triage.push(id);
      else response.skipped.push(id);
    }
    return response;
  }

  async function dryRun({ limit }: MeetingsDryRunRequest): Promise<MeetingsDryRunResponse> {
    const snapshot = read(null, { meetingsOnly: true, limit });
    if (!snapshot) throw new DryRunError("Could not read the configured Meetings folder");
    const { config } = settings();
    const catalog = registry.previewCatalog();
    const results: MeetingsDryRunResponse["results"] = [];
    for (const note of snapshot.notes) {
      const { classification, decision, route } = await classify(note, catalog, config, providers.previewComplete);
      results.push({
        noteId: note.id, title: note.title, decision,
        projectId: decision === "new_project" ? slugify(classification.suggested_new_folder_slug, "project") : route?.id ?? null,
        confidence: classification.confidence, candidates: projectSummaries((id) => catalog.find(({ route }) => route.id === id), classification.candidate_project_ids),
      });
    }
    return { results };
  }

  async function fileTriage(filing: Filing) {
    const note = readNote(filing.item.note_id);
    if (!note) throw new TriageError("The OpenWhispr note no longer exists");
    observe(note, false, now());
    const status = await schedule(note.id, true, filing);
    if (status !== "done") throw new TriageError("The meeting is not ready to file. Try again when recording has stopped");
    return status;
  }

  async function resolveTriage(item: PendingTriage, resolution:
    { action: "attach" | "new_project" | "merge"; project: CatalogProject } | { action: "dismiss" }) {
    const current = pendingById.get(item.id);
    if (!current || claimed.has(current.note_id)) throw new TriageError("Triage item is no longer available");
    if (resolution.action === "attach" || resolution.action === "new_project") {
      return fileTriage({ action: resolution.action, project: resolution.project, item: current });
    }
    if (resolution.action === "merge") {
      const filed = parseStored(FiledProject, current.ownership_json);
      if (!filed || current.kind !== "review_new_project") throw new TriageError("The filed project is unavailable");
      if (filed.route.id === resolution.project.route.id || filed.root === resolution.project.root) {
        throw new TriageError("Choose a different project to merge into");
      }
      const targets = resolveMeetingPaths(current.note_id, resolution.project.route, settings().config, homeDir, resolution.project.effectiveMap).activeTargets;
      let originals: string[] = [];
      try {
        originals = resolveMeetingPaths(current.note_id, filed.route, settings().config, homeDir).activeTargets;
      } catch {
        // Preserve any source outputs whose paths can no longer be verified.
      }
      if (originals.some((path) => targets.includes(path))) throw new TriageError("Meeting output paths would overlap");
      return fileTriage({ ...resolution, item: current, filed });
    }
    const time = now();
    const keep = current.kind === "review_new_project";
    db.transaction(() => {
      db.run(`UPDATE triage_items SET status = 'dismissed', resolved_action = 'dismiss', resolved_project_id = ?, resolved_at = ?
        WHERE id = ?`, [current.filed_project_id, time, current.id]);
      if (keep) return;
      db.run("DELETE FROM kv_state WHERE key = ?", [autoKey(current.note_id)]);
      db.run(`UPDATE note_sync_state SET status = 'preexisting', routed_project_id = NULL, routed_root = NULL, updated_at = ?
        WHERE note_id = ?`, [time, current.note_id]);
    })();
    notifyInbox(db, notify);
    changed(current.note_id);
    removeStaged(current.staged_path);
    return keep ? queryState.get(current.note_id)?.status : "preexisting";
  }

  // Why an active meeting isn't filed yet, in the order eligible() and schedule() check it.
  function waiting(noteId: number): MeetingWaiting | null {
    const state = queryState.get(noteId);
    if (state?.status !== "active") return null;
    const none = { wordCount: null, minWords: null, readyAt: null };
    if (working.has(noteId)) return { reason: "sorting", ...none };
    const { config } = settings();
    if (!config.openwhispr.enabled) return { reason: "paused", ...none };
    const note = readNote(noteId);
    if (!note) return null;
    const beat = heartbeat();
    const recordingOther = heartbeatFresh(beat, now()) && beat.meeting !== null;
    if ((note.session !== null && !note.session.finalized) || (recordingOther && String(beat.meeting?.noteId) === String(noteId))) {
      return { reason: "recording", ...none };
    }
    if (recordingOther) return { reason: "queued", ...none };
    const wordCount = renderTranscript(note, config.self_label, null).wordCount;
    if (wordCount < config.openwhispr.min_words) return { ...none, reason: "too_short", wordCount, minWords: config.openwhispr.min_words };
    const retryAt = Math.max(state.next_retry_at ?? 0, providers.untrustedReadyAt());
    if (retryAt > now()) return { ...none, reason: "retry_scheduled", readyAt: retryAt };
    const quietAt = state.last_seen_change_at + config.openwhispr.quiet_window_sec * 1000;
    if (quietAt > now()) return { ...none, reason: "quiet_window", readyAt: quietAt };
    return { reason: "queued", ...none };
  }

  return { poll, retry, sync, dryRun, readNote, projects, registry, waiting, pendingById: (id: string) => pendingById.get(id), resolveTriage, drain: () => queue.drain() };
}

export type OpenWhisprWatcher = ReturnType<typeof createOpenWhisprWatcher>;
