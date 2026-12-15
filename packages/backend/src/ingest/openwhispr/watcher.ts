import { type Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { buildChildEnv, MeetingClassificationSchema, type MeetingClassification, type MeetingReassignRequest, type MeetingWaiting, type MeetingsDryRunRequest, type MeetingsDryRunResponse, type MeetingsSyncRequest, type MeetingsSyncResponse, type NoteSyncStatus, ProjectRouteSchema, type RouteSource, SynthesisOutputSchema, type TriageKind, toSingleLine } from "@pa/shared";
import { expandHome, getConfiguredRoots, isPlainPath, normalizeLexical } from "@pa/shared/paths";
import { z } from "zod";
import { listOwnedItemsForSource } from "../../core/activityIndex";
import { below, createProjectCatalog, projectSummaries, type CatalogProject } from "../../core/catalog";
import { isInsidePaDir, PA_DEFAULTS, PA_DIR } from "../../core/fileMap";
import { migrateLegacyOwnership } from "../../core/ownershipMigrator";
import { createProjectLocks, type ProjectLocks } from "../../core/projectLock";
import { createProjectRegistry, type ProjectRegistry } from "../../core/registry";
import { type Complete, ProviderError, type ProviderRunner } from "../../core/providers";
import { defaultClassification, routeDocument, slugify } from "../../core/router";
import { atomicWrite, isGitTracked, PathSafetyError, resolveSafePath } from "../../core/safety";
import { type SettingsStore } from "../../core/settings";
import { getKv, notifyInbox, setKv, type Notify } from "../../core/state";
import { initGit, removeAutoProject, scaffoldProject, TriageError } from "../../core/triage";
import { createProjectWriter, type ProjectWriter } from "../../core/writer";
import { type OpenWhisprNote, type OpenWhisprReader, transcriptHash } from "./db";
import { MeetingOwnershipSchema, MeetingReplayOutputSchema, preflightMeeting, removeMeetingFiles, resolveMeetingPaths, RouteChangedError, SynthesisQueue, synthesizeMeeting, type MeetingReplayOutput } from "./executor";
import { renderTranscript } from "./render";

// Concept §6: backoff per source (10 min -> 30 min -> 2 h -> 6 h).
const RETRY_SECONDS = [600, 1800, 7200, 21600];
const DEFAULT_DAILY_CAP = 200;
const DAY_MS = 24 * 60 * 60_000;
export const HEARTBEAT_FRESH_MS = 30_000;
export const HEARTBEAT_FILE = "pa-recording-state.json";

type SyncState = {
  note_id: number;
  status: NoteSyncStatus;
  transcript_sha256: string;
  applied_sha256: string | null;
  last_seen_change_at: number;
  routed_project_id: string | null;
  routed_root: string | null;
  route_source: RouteSource | null;
  raw_output_path: string | null;
  note_output_path: string | null;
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
  locks?: ProjectLocks;
  writer?: ProjectWriter;
  hasOpenTodoSession?: () => boolean;
  hasOpenWishSession?: (projectRoot: string) => boolean;
  dailyCap?: number;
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
const runModeKey = (noteId: number) => `openwhispr_run_mode:${noteId}`;
const PENDING_CLEANUP_PREFIX = "openwhispr_pending_cleanup:";
const pendingCleanupKey = (noteId: number, projectId: string) => `${PENDING_CLEANUP_PREFIX}${noteId}:${projectId}`;
const RunModeSchema = z.object({ forceResync: z.boolean().optional(), reextract: z.boolean().optional() });
const PendingCleanupSchema = z.object({
  noteId: z.number().int(),
  original: FiledProject,
  keepPaths: z.array(z.string()),
  removeAutoProject: z.boolean().optional(),
});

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
  output: MeetingReplayOutputSchema,
});

export class DryRunError extends Error {}

export class ReassignError extends Error {
  constructor(message: string, readonly status: 404 | 409 = 409) {
    super(message);
  }
}

export function createOpenWhisprWatcher(options: WatcherOptions) {
  const { db, settings: store, read, providers, homeDir, notify, signal, now = Date.now } = options;
  const settings = store.get;
  const inboxDir = join(options.stateDir, "inbox");
  const backupDir = join(options.stateDir, "backups");
  const micInUse = options.micInUse ?? (() => activeMicBundleIds(signal));
  const heartbeat = options.heartbeat ?? (() => readHeartbeat(settings().config.openwhispr.db_path, homeDir));
  const claimed = new Set<number>();
  const working = new Set<number>();
  const activeReassigns = new Set<Promise<unknown>>();
  const queue = new SynthesisQueue();
  const registry = options.registry ?? createProjectRegistry({ db, settings, homeDir, now });
  const locks = options.locks ?? createProjectLocks();
  const allowedRoots = () => getConfiguredRoots(settings().config).map((root) => expandHome(root, homeDir));
  const writer =
    options.writer ??
    createProjectWriter({
      db,
      registry,
      allowedRoots,
      backupDir,
      homeDir,
      locks,
      hasOpenTodoSession: options.hasOpenTodoSession,
      hasOpenWishSession: options.hasOpenWishSession,
      now,
    });
  // Rule 2: run the one-way legacy ownership migrator once on startup.
  try {
    migrateLegacyOwnership({ db, registry, allowedRoots: allowedRoots(), homeDir, now });
  } catch {
    // Non-fatal if legacy state cannot be read in minimal test harnesses.
  }
  const projects = createProjectCatalog(registry);
  const dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
  const dailyCapReached = (at: number): boolean => {
    try {
      const row = db
        .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM provider_runs WHERE occurred_at >= ?")
        .get(at - DAY_MS);
      return (row?.n ?? 0) >= dailyCap;
    } catch {
      return false;
    }
  };
  const queryState = db.query<SyncState, [number]>(`SELECT note_id, status, transcript_sha256, applied_sha256, last_seen_change_at,
    routed_project_id, routed_root, route_source, raw_output_path, note_output_path, attempts, next_retry_at, applied_rev, attempted_rev FROM note_sync_state WHERE note_id = ?`);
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
    const readEntry = () => {
      const entry = parseStored(ReplayEntry, getKv(db, key));
      if (!entry || entry.sha !== sha) return undefined;
      return entry.routeId === routeId || (selectedId !== undefined && entry.routeId === selectedId) ? entry : undefined;
    };
    return {
      load: () => readEntry()?.output,
      save: (output: MeetingReplayOutput) => {
        setKv(db, key, JSON.stringify({ sha, routeId, output }), now());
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
    const delay = RETRY_SECONDS[attempts - 1] ?? RETRY_SECONDS[RETRY_SECONDS.length - 1]!;
    db.run(`UPDATE note_sync_state SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?, attempted_rev = ?
      WHERE note_id = ?`, [failed ? "failed" : "active", attempts, failed ? null : time + delay * 1000, kind, time,
      failed ? rev : state.attempted_rev, noteId]);
    if (failed) notifyInbox(db, notify);
  }

  function eligible(note: OpenWhisprNote, state: SyncState, explicit: boolean, triage = false): boolean {
    if (note.session !== null && !note.session.finalized) return false;
    if ((!triage && state.status !== "active") || !settings().config.openwhispr.enabled || signal?.aborted || (state.next_retry_at ?? 0) > now() || providers.untrustedReadyAt() > now()) return false;
    if (!explicit && !triage && dailyCapReached(now())) return false;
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

  function runCleanupUnlocked(
    noteId: number,
    original: z.infer<typeof FiledProject>,
    keepPaths: readonly string[],
    editorChecks?: { hasOpenTodoSession?: () => boolean; hasOpenWishSession?: (projectRoot: string) => boolean },
    cleanupKey = pendingCleanupKey(noteId, original.route.id),
  ): { backups: { path: string; sha256: string }[]; skippedDueToOpenEditor: boolean } {
    const childProjects = registry.list(true).filter((entry) => entry.id !== original.route.id && below(entry.root, original.root));
    const ownedTodoItems = listOwnedItemsForSource(db, original.route.id, "meeting", String(noteId), "todo").map((item) => ({
      itemId: item.itemId,
      text: item.text,
      fileRel: item.fileRel,
      status: item.status,
    }));
    const ownedWishItems = listOwnedItemsForSource(db, original.route.id, "meeting", String(noteId), "wish").map((item) => ({
      itemId: item.itemId,
      text: item.text,
      fileRel: item.fileRel,
      status: item.status,
    }));
    let skippedDueToOpenEditor = false;
    writer.retirePendingSourceEventsUnlocked({
      projectId: original.route.id,
      canonicalRoot: original.root,
      allowedRoots: allowedRoots(),
      sourceKind: "meeting",
      sourceId: String(noteId),
      reason: "rerouted",
    });
    const createdBackups = removeMeetingFiles({
      noteId, route: original.route, root: original.root, config: settings().config,
      ownership: original.ownership, homeDir, keepPaths,
      childProjects, isFileAllowed: (rel) => registry.isFileWriteAllowed(original.route.id, rel), backupDir,
      ownedTodoItems, ownedWishItems,
      hasOpenTodoSession: editorChecks?.hasOpenTodoSession ?? options.hasOpenTodoSession,
      hasOpenWishSession: editorChecks?.hasOpenWishSession ?? options.hasOpenWishSession,
      onSkippedOpenEditor: () => {
        skippedDueToOpenEditor = true;
      },
      db, now,
    });
    // Only clear the pending cleanup record when no file was skipped due to an open editor.
    if (!skippedDueToOpenEditor) {
      db.run("DELETE FROM kv_state WHERE key = ?", [cleanupKey]);
    }
    const prevBackups = (original.ownership.backups ?? []).filter((b): b is { path: string; sha256: string } => typeof b !== "string");
    return {
      backups: [...new Map([...prevBackups, ...createdBackups].map((b) => [b.path, b])).values()],
      skippedDueToOpenEditor,
    };
  }

  async function runPendingCleanup(
    noteId: number,
    original: z.infer<typeof FiledProject>,
    keepPaths: readonly string[],
    removeAuto = true,
    cleanupKey = pendingCleanupKey(noteId, original.route.id),
  ): Promise<void> {
    const outcome = await locks.withProject(original.route.id, () => {
      if (getKv(db, cleanupKey) === null) {
        return { skipped: true, backups: [] as { path: string; sha256: string }[] };
      }
      if (queryState.get(noteId)?.routed_project_id === original.route.id) {
        db.run("DELETE FROM kv_state WHERE key = ?", [cleanupKey]);
        return { skipped: true, backups: [] as { path: string; sha256: string }[] };
      }
      const res = runCleanupUnlocked(noteId, original, keepPaths, undefined, cleanupKey);
      return { skipped: res.skippedDueToOpenEditor, backups: res.backups };
    });
    if (!outcome.skipped && removeAuto) {
      await removeAutoProject(store, registry, original, homeDir, "privat", outcome.backups).catch(() => options.log?.("openwhispr.worker"));
    }
  }

  function schedule(
    noteId: number,
    explicit = false,
    filing?: Filing,
    runOpts?: { forceResync?: boolean; reextract?: boolean },
  ): Promise<NoteSyncStatus | undefined> {
    if (claimed.has(noteId) || signal?.aborted) return Promise.resolve(undefined);
    claimed.add(noteId);
    const effectiveRunOpts = runOpts ?? parseStored(RunModeSchema, getKv(db, runModeKey(noteId)));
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
          return locks.withProject(route.id, async () => {
            const validateRoute = async () => {
              await store.reload();
              const live = registry.resolve(route.id, root, true);
              if (!live) throw new PathSafetyError("The selected project is no longer available");
              if (live.source !== source || live.root !== root || live.mapRevision !== mapRevision || JSON.stringify(live.route) !== JSON.stringify(route)) {
                throw new RouteChangedError("The selected project map changed during synthesis");
              }
            };
            if (!filing && !state.routed_project_id) {
              db.run("UPDATE note_sync_state SET routed_project_id = ?, routed_root = ?, route_source = 'ai' WHERE note_id = ?", [route.id, root, noteId]);
            }
            const replay = replayFor(noteId, state.transcript_sha256, route.id, !filing ? selectedId : undefined);
            const storedOwnership = merge ? undefined : parseStored(MeetingOwnershipSchema, getKv(db, ownershipKey(noteId)));
            return {
              replay,
              paths: await synthesizeMeeting({
                note, route, classification, config: settings().config, complete: providers.complete, backupDir, homeDir, stillCurrent, replay,
                discovered: source === "discovered", effectiveMap, isFileAllowed: (rel) => registry.isFileWriteAllowed(route.id, rel),
                hasOpenTodoSession: options.hasOpenTodoSession,
                db, writer, registry,
                forceResync: effectiveRunOpts?.forceResync,
                reextract: effectiveRunOpts?.reextract,
                appliedSha: state.applied_sha256,
                currentSha: state.transcript_sha256,
                previousProjectId: state.routed_project_id,
                now, validateRoute, ownership: storedOwnership,
              }),
            };
          });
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
        const keepPaths = [paths.raw, paths.note, paths.todos, paths.timeline, ...(paths.wishes ? [paths.wishes] : [])];
        const nextRouteSource: RouteSource | null = filing ? "user" : !state.routed_project_id ? "ai" : state.route_source;
        const changedInbox = db.transaction(() => {
          replay.clear();
          db.run("DELETE FROM kv_state WHERE key = ?", [autoKey(noteId)]);
          db.run("DELETE FROM kv_state WHERE key = ?", [runModeKey(noteId)]);
          db.run("DELETE FROM kv_state WHERE key = ?", [pendingCleanupKey(noteId, route.id)]);
          const legacyCleanupKey = `${PENDING_CLEANUP_PREFIX}${noteId}`;
          const legacyCleanup = parseStored(PendingCleanupSchema, getKv(db, legacyCleanupKey));
          if (legacyCleanup?.original.route.id === route.id) {
            db.run("DELETE FROM kv_state WHERE key = ?", [legacyCleanupKey]);
          }
          setKv(db, ownershipKey(noteId), JSON.stringify(paths.ownership), now());
          if (merge && liveMergeFiled) {
            setKv(db, pendingCleanupKey(noteId, liveMergeFiled.route.id), JSON.stringify({ noteId, original: liveMergeFiled, keepPaths, removeAutoProject: true }), now());
          }
          db.run(`UPDATE note_sync_state SET status = 'done', routed_project_id = ?, routed_root = ?, route_source = ?, applied_sha256 = ?,
            raw_output_path = ?, note_output_path = ?, attempts = 0, next_retry_at = NULL, last_error = NULL, applied_rev = ?, updated_at = ?
            WHERE note_id = ?`, [route.id, root, nextRouteSource, state.transcript_sha256, paths.raw, paths.note, note.session?.publishedRev ?? null, now(), noteId]);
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
          await runPendingCleanup(noteId, liveMergeFiled, keepPaths, true, pendingCleanupKey(noteId, liveMergeFiled.route.id));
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
    // Resume any crash-interrupted merge/reroute cleanups.
    const pendingCleanups = db
      .query<{ key: string; value: string }, []>("SELECT key, value FROM kv_state WHERE key LIKE 'openwhispr_pending_cleanup:%'")
      .all();
    for (const row of pendingCleanups) {
      const parsed = parseStored(PendingCleanupSchema, row.value);
      if (!parsed || claimed.has(parsed.noteId)) continue;
      const expectedKey = pendingCleanupKey(parsed.noteId, parsed.original.route.id);
      if (row.key !== expectedKey) {
        // Migrate legacy openwhispr_pending_cleanup:${noteId} key to per-(noteId, projectId).
        db.transaction(() => {
          if (getKv(db, expectedKey) === null) {
            setKv(db, expectedKey, row.value, time);
          }
          db.run("DELETE FROM kv_state WHERE key = ?", [row.key]);
        })();
      }
      void runPendingCleanup(parsed.noteId, parsed.original, parsed.keepPaths, parsed.removeAutoProject ?? true, expectedKey).catch(() => options.log?.("openwhispr.worker"));
    }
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
        (existing.status === "preexisting" && request.noteId === note.id) ||
        (existing.status === "done" && (request.forceResync || request.reextract));
      if (!accepted || request.dryRun || claimed.has(note.id)) return { id: note.id, status: undefined };
      observe(note, false, now());
      reactivate(note.id);
      if (request.forceResync || request.reextract) {
        setKv(db, runModeKey(note.id), JSON.stringify({ forceResync: Boolean(request.forceResync), reextract: Boolean(request.reextract) }), now());
      } else {
        db.run("DELETE FROM kv_state WHERE key = ?", [runModeKey(note.id)]);
      }
      return { id: note.id, status: await schedule(note.id, true, undefined, { forceResync: request.forceResync, reextract: request.reextract }) };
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
      if (keep) {
        db.run("UPDATE note_sync_state SET route_source = 'user', updated_at = ? WHERE note_id = ?", [time, current.note_id]);
        return;
      }
      db.run("DELETE FROM kv_state WHERE key = ?", [autoKey(current.note_id)]);
      db.run(`UPDATE note_sync_state SET status = 'preexisting', routed_project_id = NULL, routed_root = NULL, route_source = NULL, updated_at = ?
        WHERE note_id = ?`, [time, current.note_id]);
    })();
    notifyInbox(db, notify);
    changed(current.note_id);
    removeStaged(current.staged_path);
    return keep ? queryState.get(current.note_id)?.status : "preexisting";
  }

  // Why an active meeting isn't filed yet, in the order eligible() and schedule() check it; a failed one only says filing is off.
  function waiting(noteId: number): MeetingWaiting | null {
    const state = queryState.get(noteId);
    if (state?.status !== "active" && state?.status !== "failed") return null;
    const none = { wordCount: null, minWords: null, readyAt: null };
    if (working.has(noteId)) return { reason: "sorting", ...none };
    const { config } = settings();
    if (!config.openwhispr.enabled) return { reason: "paused", ...none };
    if (state.status === "failed") return null;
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

  function buildOriginalProject(
    noteId: number,
    state: SyncState,
    title: string,
    pending: PendingTriage | null,
  ): { original: z.infer<typeof FiledProject>; isAutoReview: boolean } | undefined {
    const storedOwnership = parseStored(MeetingOwnershipSchema, getKv(db, ownershipKey(noteId)));
    const pendingReview = pending?.kind === "review_new_project" ? parseStored(FiledProject, pending.ownership_json) : undefined;
    if (pendingReview && (!state.routed_project_id || pendingReview.route.id === state.routed_project_id)) {
      return {
        original: storedOwnership ? { ...pendingReview, ownership: storedOwnership } : pendingReview,
        isAutoReview: true,
      };
    }
    if (!state.routed_project_id) return undefined;
    const resolved = registry.resolve(state.routed_project_id, state.routed_root, true);
    const ownership = storedOwnership ?? { raw: "", note: "", timeline: null };
    if (resolved && resolved.root !== null) {
      return {
        original: {
          root: resolved.root,
          route: resolved.route,
          classification: defaultClassification(title, resolved.route.id, "Previously filed"),
          ownership,
        },
        isAutoReview: false,
      };
    }
    if (!state.routed_root) return undefined;
    try {
      const lexical = normalizeLexical(state.routed_root, homeDir);
      if (!isPlainPath(lexical, "dir")) return undefined;
      const oldRoot = resolveSafePath(state.routed_root, state.routed_root, allowedRoots(), homeDir);
      if (oldRoot !== lexical) return undefined;
      const relDir = (filePath: string | null): string | undefined => {
        if (!filePath) return undefined;
        const rel = relative(oldRoot, dirname(filePath)).replaceAll("\\", "/");
        return rel && !rel.startsWith("..") && !rel.startsWith("/") ? rel : undefined;
      };
      const rawDir = relDir(state.raw_output_path);
      const notesDir = relDir(state.note_output_path);
      const isPaLayout = notesDir === PA_DEFAULTS.meetings || rawDir === PA_DEFAULTS.raw_transcripts || (notesDir !== undefined && isInsidePaDir(notesDir));
      const route = ProjectRouteSchema.parse({
        id: state.routed_project_id,
        root_path: oldRoot,
        name: basename(oldRoot),
        ...(rawDir ? { raw_transcripts_dir: rawDir } : {}),
        ...(notesDir ? { notes_dir: notesDir } : {}),
        ...(isPaLayout ? { todos_path: PA_DEFAULTS.todo_target, timeline_path: PA_DEFAULTS.timeline } : {}),
      });
      return {
        original: {
          root: oldRoot,
          route,
          classification: defaultClassification(title, route.id, "Previously filed"),
          ownership,
        },
        isAutoReview: false,
      };
    } catch {
      return undefined;
    }
  }

  async function rollbackCreatedProject(
    noteId: number,
    created: { route: z.infer<typeof ProjectRouteSchema>; root: string },
    parent: "privat" | "projects",
  ): Promise<void> {
    await locks.withProject(created.route.id, () => {
      try {
        const lexical = normalizeLexical(created.root, homeDir);
        if (!isPlainPath(lexical, "dir")) return;
        const safeRoot = resolveSafePath(created.root, created.root, allowedRoots(), homeDir);
        if (safeRoot !== lexical || safeRoot !== created.root) return;
        const removePlainFile = (relPath: string) => {
          const candidate = join(safeRoot, relPath);
          const safe = resolveSafePath(candidate, safeRoot, allowedRoots(), homeDir);
          if (safe !== candidate) return;
          const stat = lstatSync(safe, { throwIfNoEntry: false });
          if (!stat || !stat.isFile() || isGitTracked(safe)) return;
          unlinkSync(safe);
        };
        const removePlainTree = (relDir: string) => {
          const dirPath = join(safeRoot, relDir);
          const safeDir = resolveSafePath(dirPath, safeRoot, allowedRoots(), homeDir);
          if (safeDir !== dirPath) return;
          const stat = lstatSync(safeDir, { throwIfNoEntry: false });
          if (!stat || !stat.isDirectory()) return;
          for (const entry of readdirSync(safeDir, { withFileTypes: true })) {
            const childRel = `${relDir}/${entry.name}`;
            if (entry.isDirectory()) removePlainTree(childRel);
            else if (entry.isFile()) removePlainFile(childRel);
          }
          try {
            rmdirSync(safeDir);
          } catch {
            // Leave directory intact if anything unrecognized remains.
          }
        };
        const filename = `openwhispr-${noteId}.md`;
        const partialFiles = new Set<string>([
          `${created.route.raw_transcripts_dir}/${filename}`,
          `${created.route.notes_dir}/${filename}`,
          created.route.todos_path,
          created.route.timeline_path,
          PA_DEFAULTS.todo_target,
          PA_DEFAULTS.timeline,
          PA_DEFAULTS.wishes,
        ]);
        for (const rel of partialFiles) {
          try {
            removePlainFile(rel);
          } catch {
            // Best-effort cleanup of partial meeting outputs before scaffold teardown.
          }
        }
        try {
          removePlainTree(`${PA_DIR}/history`);
        } catch {
          // Best-effort cleanup of PA history backups.
        }
        try {
          const logDir = join(safeRoot, PA_DIR, "log");
          const safeLogDir = resolveSafePath(logDir, safeRoot, allowedRoots(), homeDir);
          if (safeLogDir === logDir && lstatSync(safeLogDir, { throwIfNoEntry: false })?.isDirectory()) {
            for (const entry of readdirSync(safeLogDir, { withFileTypes: true })) {
              if (entry.isFile() && /^\d{4}-\d{2}\.jsonl$/.test(entry.name)) {
                removePlainFile(`${PA_DIR}/log/${entry.name}`);
              }
            }
          }
        } catch {
          // Best-effort cleanup of PA log files.
        }
      } catch {
        // Best-effort cleanup before removeAutoProject.
      }
      try {
        db.transaction(() => {
          db.run("DELETE FROM activity_events WHERE project_id = ?", [created.route.id]);
          db.run("DELETE FROM item_index WHERE project_id = ?", [created.route.id]);
          db.run("DELETE FROM item_tombstones WHERE project_id = ?", [created.route.id]);
          db.run("DELETE FROM project_log_cursor WHERE project_id = ?", [created.route.id]);
          const replayKey = `openwhispr_synthesis:${noteId}`;
          const replayEntry = parseStored(ReplayEntry, getKv(db, replayKey));
          if (replayEntry?.routeId === created.route.id) {
            db.run("DELETE FROM kv_state WHERE key = ?", [replayKey]);
          }
        })();
      } catch {
        // Best-effort cleanup of SQLite rows for the rolled-back project.
      }
    });
    await removeAutoProject(store, registry, created, homeDir, parent).catch(() => undefined);
  }

  async function reassignMeetingImpl(
    noteId: number,
    request: MeetingReassignRequest,
    opts?: { hasOpenTodoSession?: () => boolean; hasOpenWishSession?: (projectRoot: string) => boolean },
  ): Promise<{ warning?: string }> {
    const state = queryState.get(noteId);
    if (!state) throw new ReassignError("Unknown meeting", 404);
    if (claimed.has(noteId) || working.has(noteId)) {
      throw new ReassignError("Meeting is currently being synthesized. Try again once it finishes", 409);
    }
    const beat = heartbeat();
    const recordingThis = heartbeatFresh(beat, now()) && beat.meeting !== null && String(beat.meeting.noteId) === String(noteId);
    const liveNote = readNote(noteId);
    if (recordingThis || (liveNote !== undefined && liveNote.session !== null && !liveNote.session.finalized)) {
      throw new ReassignError("Cannot change project while the meeting is still recording", 409);
    }
    if (state.status === "active") {
      throw new ReassignError("Cannot change project while the meeting is active or waiting to be processed", 409);
    }

    const confirmCurrent = (resolvedAction: string): { warning?: string } => {
      const time = now();
      const changedInbox = db.transaction(() => {
        db.run("UPDATE note_sync_state SET route_source = 'user', updated_at = ? WHERE note_id = ?", [time, noteId]);
        if (state.routed_project_id) {
          db.run("DELETE FROM kv_state WHERE key = ?", [pendingCleanupKey(noteId, state.routed_project_id)]);
        }
        const pending = pendingFor.get(noteId);
        if (pending?.kind === "review_new_project") {
          db.run(`UPDATE triage_items SET status = 'resolved', resolved_action = ?, resolved_project_id = ?, resolved_at = ?
            WHERE id = ?`, [resolvedAction, state.routed_project_id ?? pending.filed_project_id, time, pending.id]);
          return true;
        }
        return false;
      })();
      if (changedInbox) notifyInbox(db, notify);
      changed(noteId);
      return {};
    };

    if (request.action === "confirm") {
      if (state.status !== "done" || !state.routed_project_id) {
        throw new ReassignError("Meeting has not been filed to a project yet", 409);
      }
      claimed.add(noteId);
      try {
        return confirmCurrent("confirm");
      } finally {
        claimed.delete(noteId);
      }
    }

    let target: CatalogProject | undefined;
    if (request.action === "assign") {
      target = registry.resolve(request.projectId, null, true);
      if (!target) throw new ReassignError("Unknown project", 409);
      if (
        state.status === "done" &&
        state.routed_project_id === target.route.id &&
        (!state.routed_root || state.routed_root === target.root)
      ) {
        claimed.add(noteId);
        try {
          return confirmCurrent("assign");
        } finally {
          claimed.delete(noteId);
        }
      }
    }

    if (!liveNote) throw new ReassignError("The OpenWhispr note no longer exists", 409);
    const pending = pendingFor.get(noteId);
    let previous = buildOriginalProject(noteId, state, liveNote.title, pending);
    // Retrying a failed/needs_triage meeting into its provisionally recorded project skips overlap checks and self-cleanup.
    const sameProjectAsPrevious = Boolean(
      state.status !== "done" &&
      target &&
      previous &&
      (previous.original.route.id === target.route.id || previous.original.root === target.root),
    );
    const retryingSameProject = Boolean(
      sameProjectAsPrevious ||
      (state.status !== "done" && target && state.routed_project_id === target.route.id),
    );
    const retryOwnership = retryingSameProject ? parseStored(MeetingOwnershipSchema, getKv(db, ownershipKey(noteId))) : undefined;
    if (sameProjectAsPrevious) {
      previous = undefined;
    }
    const todoOpen = () => Boolean(options.hasOpenTodoSession?.() || opts?.hasOpenTodoSession?.());
    const wishOpen = (root: string | null | undefined) =>
      Boolean(root && (options.hasOpenWishSession?.(root) || opts?.hasOpenWishSession?.(root)));
    const assertEditorsClosed = (targetRoot?: string | null) => {
      if (todoOpen()) throw new ReassignError("Cannot change project while a To-dos edit session is active", 409);
      if (wishOpen(previous?.original.root) || wishOpen(targetRoot)) {
        throw new ReassignError("Cannot change project while a Wishes edit session is active", 409);
      }
    };
    assertEditorsClosed(target?.root);

    claimed.add(noteId);
    let createdProject: { route: z.infer<typeof ProjectRouteSchema>; root: string } | undefined;
    let committed = false;
    try {
      if (request.action === "create_project") {
        try {
          const created = await scaffoldProject({
            settings: store,
            registry,
            noteId,
            slug: request.slug,
            name: request.name ?? request.slug,
            parent: request.parent,
            homeDir,
          });
          createdProject = created;
          target = registry.resolve(created.route.id, created.root, true);
          if (!target) throw new ReassignError("Could not resolve newly created project", 409);
        } catch (error) {
          if (error instanceof ReassignError) throw error;
          if (error instanceof TriageError || error instanceof PathSafetyError) {
            throw new ReassignError(error.message, 409);
          }
          throw error;
        }
        assertEditorsClosed(target.root);
      }
      if (!target) throw new ReassignError("Unknown project", 409);

      const targetPaths = preflightMeeting(noteId, target.route, settings().config, homeDir, false, target.effectiveMap).activeTargets;
      if (previous) {
        let originals: string[] = [];
        try {
          originals = resolveMeetingPaths(noteId, previous.original.route, settings().config, homeDir).activeTargets;
        } catch {
          // Preserve any source outputs whose paths can no longer be verified.
        }
        if (originals.some((path) => targetPaths.includes(path))) {
          throw new ReassignError("Meeting output paths would overlap", 409);
        }
      }

      const sha = transcriptHash(liveNote);
      const stillCurrent = () => {
        if (signal?.aborted) return false;
        const live = readNote(noteId);
        const liveBeat = heartbeat();
        if (heartbeatFresh(liveBeat, now()) && liveBeat.meeting !== null && String(liveBeat.meeting.noteId) === String(noteId)) return false;
        return live !== undefined && transcriptHash(live) === sha && (live.session?.finalized ?? true) &&
          live.session?.publishedRev === liveNote.session?.publishedRev;
      };
      const baseClassification = previous?.original.classification
        ? { ...previous.original.classification, project_id: target.route.id, reason: "Reassigned by user" }
        : defaultClassification(liveNote.title, target.route.id, "Reassigned by user");

      working.add(noteId);
      changed(noteId);

      const lockIds = previous ? [previous.original.route.id, target.route.id] : [target.route.id];
      let activeTarget = target;
      let changedInbox = false;
      let stagedPaths: { staged_path: string }[] = [];
      let ownedBackups: { path: string; sha256: string }[] = [];
      let cleanupCompleted = !previous;

      await locks.withProjects(lockIds, async () => {
        assertEditorsClosed(activeTarget.root);
        if (!stillCurrent()) throw new ReassignError("The meeting changed while moving. Please try again", 409);

        const runTarget = async (proj: CatalogProject) => {
          const { route, root, source, mapRevision, effectiveMap } = proj;
          const validateRoute = async () => {
            await store.reload();
            const live = registry.resolve(route.id, root, true);
            if (!live) throw new PathSafetyError("The selected project is no longer available");
            if (live.source !== source || live.root !== root || live.mapRevision !== mapRevision || JSON.stringify(live.route) !== JSON.stringify(route)) {
              throw new RouteChangedError("The selected project map changed during synthesis");
            }
          };
          const replay = replayFor(noteId, sha, route.id);
          return {
            replay,
            paths: await synthesizeMeeting({
              note: liveNote,
              route,
              classification: { ...baseClassification, project_id: route.id },
              config: settings().config,
              complete: providers.complete,
              backupDir,
              homeDir,
              stillCurrent,
              replay,
              discovered: source === "discovered",
              effectiveMap,
              isFileAllowed: (rel) => registry.isFileWriteAllowed(route.id, rel),
              hasOpenTodoSession: todoOpen,
              db,
              writer,
              registry,
              appliedSha: state.applied_sha256,
              currentSha: sha,
              previousProjectId: state.routed_project_id,
              now,
              validateRoute,
              ownership: retryOwnership,
            }),
          };
        };

        let result: Awaited<ReturnType<typeof runTarget>>;
        try {
          result = await runTarget(activeTarget);
        } catch (error) {
          if (error instanceof RouteChangedError) {
            const refreshed = registry.resolve(activeTarget.route.id, activeTarget.root, true);
            if (!refreshed) throw new PathSafetyError("The selected project is no longer available");
            activeTarget = refreshed;
            result = await runTarget(activeTarget);
          } else {
            throw error;
          }
        }
        const { replay, paths } = result;
        if (!paths) throw new ReassignError("The meeting changed while moving. Please try again", 409);

        stagedPaths = stagedFor.all(noteId);
        const keepPaths = [paths.raw, paths.note, paths.todos, paths.timeline, ...(paths.wishes ? [paths.wishes] : [])];
        const time = now();
        changedInbox = db.transaction(() => {
          replay.clear();
          db.run("DELETE FROM kv_state WHERE key = ?", [autoKey(noteId)]);
          db.run("DELETE FROM kv_state WHERE key = ?", [runModeKey(noteId)]);
          db.run("DELETE FROM kv_state WHERE key = ?", [pendingCleanupKey(noteId, activeTarget.route.id)]);
          const legacyCleanupKey = `${PENDING_CLEANUP_PREFIX}${noteId}`;
          const legacyCleanup = parseStored(PendingCleanupSchema, getKv(db, legacyCleanupKey));
          if (legacyCleanup?.original.route.id === activeTarget.route.id) {
            db.run("DELETE FROM kv_state WHERE key = ?", [legacyCleanupKey]);
          }
          setKv(db, ownershipKey(noteId), JSON.stringify(paths.ownership), time);
          if (previous) {
            setKv(
              db,
              pendingCleanupKey(noteId, previous.original.route.id),
              JSON.stringify({
                noteId,
                original: previous.original,
                keepPaths,
                removeAutoProject: previous.isAutoReview,
              }),
              time,
            );
          }
          db.run(`UPDATE note_sync_state SET status = 'done', routed_project_id = ?, routed_root = ?, route_source = 'user',
            transcript_sha256 = ?, applied_sha256 = ?, raw_output_path = ?, note_output_path = ?, attempts = 0,
            next_retry_at = NULL, last_error = NULL, applied_rev = ?, updated_at = ?
            WHERE note_id = ?`, [
            activeTarget.route.id,
            activeTarget.root,
            sha,
            sha,
            paths.raw,
            paths.note,
            liveNote.session?.publishedRev ?? null,
            time,
            noteId,
          ]);
          const triageChanges = db.run(`UPDATE triage_items SET status = 'resolved', resolved_action = ?, resolved_project_id = ?, resolved_at = ?
            WHERE note_id = ? AND status = 'pending'`, [request.action, activeTarget.route.id, time, noteId]).changes;
          return triageChanges > 0 || state.status === "failed";
        })();
        committed = true;

        if (previous) {
          try {
            const cleanup = runCleanupUnlocked(
              noteId,
              previous.original,
              keepPaths,
              {
                hasOpenTodoSession: todoOpen,
                hasOpenWishSession: wishOpen,
              },
              pendingCleanupKey(noteId, previous.original.route.id),
            );
            ownedBackups = cleanup.backups;
            cleanupCompleted = !cleanup.skippedDueToOpenEditor;
          } catch {
            // Post-commit cleanup errors keep pendingCleanupKey intact for poll() to retry.
            options.log?.("openwhispr.worker");
          }
        }
      });

      for (const { staged_path } of stagedPaths) {
        try {
          removeStaged(staged_path);
        } catch {
          options.log?.("openwhispr.worker");
        }
      }
      if (changedInbox) notifyInbox(db, notify);
      if (previous?.isAutoReview && cleanupCompleted) {
        await removeAutoProject(store, registry, previous.original, homeDir, "privat", ownedBackups).catch(() => options.log?.("openwhispr.worker"));
      }
      const gitRoot = activeTarget.root ?? createdProject?.root;
      if (request.action === "create_project" && request.git_init && (!gitRoot || !initGit(gitRoot))) {
        return { warning: "The meeting was filed, but Git initialization failed" };
      }
      return {};
    } catch (error) {
      if (createdProject && !committed && request.action === "create_project") {
        await rollbackCreatedProject(noteId, createdProject, request.parent).catch(() => undefined);
      }
      if (error instanceof RouteChangedError) {
        throw new ReassignError("The project map changed while moving. Please try again", 409);
      }
      throw error;
    } finally {
      claimed.delete(noteId);
      const wasWorking = working.delete(noteId);
      if (wasWorking) changed(noteId);
    }
  }

  function reassignMeeting(
    noteId: number,
    request: MeetingReassignRequest,
    opts?: { hasOpenTodoSession?: () => boolean; hasOpenWishSession?: (projectRoot: string) => boolean },
  ): Promise<{ warning?: string }> {
    const promise = reassignMeetingImpl(noteId, request, opts);
    activeReassigns.add(promise);
    promise.then(
      () => {
        activeReassigns.delete(promise);
      },
      () => {
        activeReassigns.delete(promise);
      },
    );
    return promise;
  }

  return { poll, retry, sync, dryRun, readNote, projects, registry, locks, writer, waiting, complete: providers.complete,
    pendingById: (id: string) => pendingById.get(id), resolveTriage, reassignMeeting,
    drain: async () => {
      do {
        await Promise.allSettled([...activeReassigns]);
        await queue.drain();
        await locks.drain();
      } while (activeReassigns.size > 0);
    },
    hasPendingWork: () => working.size > 0 || claimed.size > 0 || activeReassigns.size > 0 };
}

export type OpenWhisprWatcher = ReturnType<typeof createOpenWhisprWatcher>;
