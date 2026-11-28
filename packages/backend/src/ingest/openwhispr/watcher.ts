import { type Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildChildEnv, type MeetingClassification, type MeetingsSyncRequest, type MeetingsSyncResponse, type NoteSyncStatus, type ProjectRoute, SynthesisOutputSchema, toSingleLine } from "@pa/shared";
import { expandHome } from "@pa/shared/paths";
import { z } from "zod";
import { ProviderError, type ProviderRunner } from "../../core/providers";
import { defaultClassification, routeDocument } from "../../core/router";
import { atomicWrite, PathSafetyError, resolveSafePath } from "../../core/safety";
import { type Settings } from "../../core/settings";
import { getKv, notifyInbox, setKv, type Notify } from "../../core/state";
import { type OpenWhisprNote, type OpenWhisprReader, transcriptHash } from "./db";
import { SynthesisQueue, synthesizeMeeting } from "./executor";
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
  attempts: number;
  next_retry_at: number | null;
  applied_rev: number | null;
  attempted_rev: number | null;
};

export type PendingTriage = { id: string; note_id: number; staged_path: string };

type WatcherOptions = {
  db: Database;
  settings: () => Settings;
  read: OpenWhisprReader;
  providers: ProviderRunner;
  stateDir: string;
  homeDir?: string;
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

const ReplayEntry = z.object({ sha: z.string(), routeId: z.string(), output: SynthesisOutputSchema });

export function createOpenWhisprWatcher(options: WatcherOptions) {
  const { db, settings, read, providers, homeDir, notify, signal, now = Date.now } = options;
  const inboxDir = join(options.stateDir, "inbox");
  const backupDir = join(options.stateDir, "backups");
  const micInUse = options.micInUse ?? (() => activeMicBundleIds(signal));
  const heartbeat = options.heartbeat ?? (() => readHeartbeat(settings().config.openwhispr.db_path, homeDir));
  const claimed = new Set<number>();
  const queue = new SynthesisQueue();
  const queryState = db.query<SyncState, [number]>(`SELECT note_id, status, transcript_sha256, last_seen_change_at,
    routed_project_id, attempts, next_retry_at, applied_rev, attempted_rev FROM note_sync_state WHERE note_id = ?`);
  const pendingFor = db.query<PendingTriage, [number]>(`SELECT id, note_id, staged_path FROM triage_items
    WHERE note_id = ? AND status = 'pending'`);
  const stagedFor = db.query<{ staged_path: string }, [number]>("SELECT staged_path FROM triage_items WHERE note_id = ?");
  const pendingById = db.query<PendingTriage, [string]>(`SELECT id, note_id, staged_path FROM triage_items
    WHERE id = ? AND status = 'pending'`);
  const insert = db.query(`INSERT INTO note_sync_state
    (note_id, space_id, account_id, title, note_created_at, status, transcript_sha256, last_seen_change_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  function removeStaged(path: string): void {
    rmSync(resolveSafePath(path, inboxDir, [options.stateDir]), { force: true });
  }

  function replayFor(noteId: number, sha: string, routeId: string) {
    const key = `openwhispr_synthesis:${noteId}`;
    return {
      load() {
        try {
          const entry = ReplayEntry.safeParse(JSON.parse(getKv(db, key) ?? "null")).data;
          return entry?.sha === sha && entry.routeId === routeId ? entry.output : undefined;
        } catch {
          return undefined;
        }
      },
      save: (output: z.infer<typeof SynthesisOutputSchema>) => setKv(db, key, JSON.stringify({ sha, routeId, output }), now()),
      clear: () => db.run("DELETE FROM kv_state WHERE key = ?", [key]),
    };
  }

  function stage(note: OpenWhisprNote, classification: MeetingClassification, reason = classification.reason): void {
    const existing = pendingFor.get(note.id);
    const id = existing?.id ?? crypto.randomUUID();
    const path = resolveSafePath(join(inboxDir, `${id}.md`), inboxDir, [options.stateDir]);
    const rendered = renderTranscript(note, settings().config.self_label, queryState.get(note.id)?.routed_project_id ?? null, classification.participants);
    atomicWrite(path, rendered.markdown);
    const time = now();
    db.transaction(() => {
      db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        ON CONFLICT(note_id) WHERE status = 'pending' DO UPDATE SET staged_path = excluded.staged_path,
        summary = excluded.summary, suggested_new_folder_slug = excluded.suggested_new_folder_slug,
        candidates_json = excluded.candidates_json, reason = excluded.reason`,
        [id, note.id, path, toSingleLine(classification.one_line_summary, 400),
          classification.suggested_new_folder_slug, JSON.stringify(classification.candidate_project_ids), toSingleLine(reason, 400), time]);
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
        if (pending) {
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

  function eligible(note: OpenWhisprNote, state: SyncState, explicit: boolean): boolean {
    if (note.session !== null && !note.session.finalized) return false;
    if (state.status !== "active" || !settings().config.openwhispr.enabled || signal?.aborted || (state.next_retry_at ?? 0) > now() || providers.untrustedReadyAt() > now()) return false;
    const { config } = settings();
    return explicit || (now() - state.last_seen_change_at >= config.openwhispr.quiet_window_sec * 1000 &&
      renderTranscript(note, config.self_label, null).wordCount >= config.openwhispr.min_words);
  }

  function readNote(noteId: number): OpenWhisprNote | undefined {
    return read(noteId)?.notes[0];
  }

  function schedule(noteId: number, explicit = false): Promise<NoteSyncStatus | undefined> {
    if (claimed.has(noteId) || signal?.aborted) return Promise.resolve(undefined);
    claimed.add(noteId);
    return queue.run(async () => {
      const note = readNote(noteId);
      const state = queryState.get(noteId);
      if (!note || !state || transcriptHash(note) !== state.transcript_sha256 || !eligible(note, state, explicit)) return state?.status;
      const beat = heartbeat();
      const fresh = heartbeatFresh(beat, now());
      if (fresh && beat.meeting !== null) return state.status;
      const mic = await micInUse();
      const ownBundle = fresh ? beat.bundleId : null;
      if (mic === null || mic.some((id) => id !== ownBundle && settings().config.openwhispr.bundle_ids.includes(id)) || signal?.aborted) return state.status;

      const { config, routes } = settings();
      const stillCurrent = () => {
        if (signal?.aborted || !settings().config.openwhispr.enabled || queryState.get(noteId)?.transcript_sha256 !== state.transcript_sha256) return false;
        const live = readNote(noteId);
        return live !== undefined && transcriptHash(live) === state.transcript_sha256 && (live.session?.finalized ?? true) &&
          live.session?.publishedRev === note.session?.publishedRev;
      };
      let route: ProjectRoute | undefined = routes.routes.find((item) => item.id === state.routed_project_id);
      let classification = defaultClassification(note.title, state.routed_project_id, "Previously selected project");
      try {
        if (!stillCurrent()) return "active";
        if (!route) {
          const routed = await routeDocument({
            title: note.title, content: note.content, folder: note.folder_name,
            transcript: renderTranscript(note, config.self_label, null).body,
          }, routes.routes, config, providers.complete);
          if (!stillCurrent()) return "active";
          ({ classification, route } = routed);
        }
        if (!route) {
          stage(note, classification);
          return "needs_triage";
        }
        db.run("UPDATE note_sync_state SET routed_project_id = ? WHERE note_id = ?", [route.id, noteId]);
        const replay = replayFor(noteId, state.transcript_sha256, route.id);
        const paths = await synthesizeMeeting({
          note, route, classification, config, complete: providers.complete, backupDir, homeDir, stillCurrent, replay,
        });
        if (!paths) return "active";
        const staged = stagedFor.all(noteId);
        const triaged = db.transaction(() => {
          replay.clear();
          db.run(`UPDATE note_sync_state SET status = 'done', applied_sha256 = ?, raw_output_path = ?, note_output_path = ?,
            attempts = 0, next_retry_at = NULL, last_error = NULL, applied_rev = ?, updated_at = ? WHERE note_id = ?`,
            [state.transcript_sha256, paths.raw, paths.note, note.session?.publishedRev ?? null, now(), noteId]);
          return db.run("DELETE FROM triage_items WHERE note_id = ? AND status = 'pending'", [noteId]).changes > 0;
        })();
        for (const { staged_path } of staged) removeStaged(staged_path);
        if (triaged) notifyInbox(db, notify);
        return "done";
      } catch (error) {
        if (!stillCurrent()) return "active";
        if (error instanceof PathSafetyError) {
          stage(note, classification, error.message);
          return "needs_triage";
        }
        recordError(noteId, state, error, note.session?.publishedRev ?? null);
        return queryState.get(noteId)?.status;
      }
    }).finally(() => claimed.delete(noteId));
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
    const notes = settings().config.openwhispr.enabled ? read(request.noteId)?.notes ?? [] : [];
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

  async function resolveTriage(item: PendingTriage, resolution:
    { action: "attach" | "new_project"; route: ProjectRoute } | { action: "dismiss" }) {
    const current = pendingById.get(item.id);
    if (!current || claimed.has(current.note_id)) throw new Error("Triage item is no longer available");
    const route = resolution.action === "dismiss" ? null : resolution.route;
    const note = route ? readNote(item.note_id) : undefined;
    if (route && !note) throw new Error("The OpenWhispr note no longer exists");
    const time = now();
    db.transaction(() => {
      if (note) observe(note, false, time);
      db.run(`UPDATE triage_items SET status = ?, resolved_action = ?, resolved_project_id = ?, resolved_at = ?
        WHERE id = ?`, [route ? "resolved" : "dismissed", resolution.action, route?.id ?? null, time, current.id]);
      db.run("UPDATE note_sync_state SET routed_project_id = ?, updated_at = ? WHERE note_id = ?", [route?.id ?? null, time, current.note_id]);
      if (route) reactivate(current.note_id);
      else db.run("UPDATE note_sync_state SET status = 'preexisting' WHERE note_id = ?", [current.note_id]);
    })();
    notifyInbox(db, notify);
    if (route) return schedule(current.note_id, true);
    removeStaged(current.staged_path);
    return "preexisting";
  }

  return { poll, retry, sync, readNote, pendingById: (id: string) => pendingById.get(id), resolveTriage, drain: () => queue.drain() };
}

export type OpenWhisprWatcher = ReturnType<typeof createOpenWhisprWatcher>;
