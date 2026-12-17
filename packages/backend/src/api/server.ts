import { SheetOperationSchema } from "../core/sheetOperation";
import { type Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type ApiError, DoctorResponseSchema, getUntrustedProviders, HealthResponseSchema, HistoryResponseSchema, InboxResponseSchema,
  MeetingActionsRequestSchema, MeetingDetailResponseSchema, type MeetingHistoryDto, MeetingReassignRequestSchema, MeetingReassignResponseSchema, MeetingsDryRunResponseSchema, MeetingsDryRunSchema, MeetingsProjectsResponseSchema, MeetingsSyncResponseSchema, MeetingsSyncSchema, type NoteSyncStatus, type RouteSource, type TriageKind,
  type ProviderErrorKind, type ProviderId, ProviderIdSchema, type ProjectRoute, ProjectRouteSchema, ProvidersResponseSchema, RoutesResponseSchema, SecretsStatusSchema,
  VoiceDispatchRequestSchema, VoiceDispatchResponseSchema, VoiceLaunchConsumeResponseSchema, CategoriesResponseSchema, CategoryAssignSchema,
  CategoryCreateSchema, CategoryPatchSchema, ThreadCategorySchema, ThreadDetailResponseSchema, ThreadSendRequestSchema, ThreadSendResponseSchema,
  ThreadsResponseSchema, ThreadStartRequestSchema, UsageActivityQuerySchema, UsageActivityResponseSchema, UsageHistoryQuerySchema, UsageHistoryResponseSchema, UsageLimitsResponseSchema,
  AutomationSettingsPatchSchema, AutomationSettingsSchema, UsageSettingsPatchSchema, UsageSettingsSchema, VoiceTargetRequestSchema, VoiceTargetSchema, type UsageSettings, PROVIDER_RUNS_RETENTION_MS,
} from "@pa/shared";
import { type ItemCategory, ListCategorizeRequestSchema, type ListCategorizeResponse, ListTidyRequestSchema, type ListTidyResponse } from "@pa/shared";
import {
  ParentSuggestionActionRequestSchema, ParentSuggestionActionResponseSchema, ParentSuggestionsResponseSchema,
  ItemEditResponseSchema, ProjectParentRequestSchema, ProjectParentResponseSchema, TodoEditSchema, TodosResponseSchema, UsageFeaturesQuerySchema, UsageFeaturesResponseSchema, UsageRatesQuerySchema, UsageRatesResponseSchema, WishEditSchema, type TodosProject,
} from "@pa/shared";
import { expandHome, getConfiguredRoots, isPlainPath, normalizeLexical, withCanonicalMemo } from "@pa/shared/paths";
import { z } from "zod";
import { type ChatWishes } from "../automations/chatWishes";
import { derivedTodoFrom, getLatestStoredEventForSource, getProjectKnownIds, indexLogEvents, listDerivedItems, listInactiveMeetingTodoTexts, canRestoreRun, itemOrigin, listUserAddedItems } from "../core/activityIndex";
import { appendLogEvents, type ActivityEvent, type LogItem } from "../core/activityLog";
import {
  ActivityCursorError,
  ActivityResponseSchema,
  ActivityUndoRequestSchema,
  ActivityUndoResponseSchema,
  createActivityApi,
} from "../core/activityApi";
import { parseTodoLines } from "../todos/parser";
import { listTodos, readTodos, sqliteUtcToIso, todosRevision } from "../todos/todos";
import { createRevisionSnapshots, createTodoSessions, type TodoEditAppliedInfo, writeTodoEdit } from "../todos/todosEdit";
import { writeTodosFile } from "../todos/todosFile";
import { projectSummaries, sameRoot } from "../core/catalog";
import { backupToPaHistory, classifyListWrite, ensurePersonalAssistantDir, type EffectiveMap } from "../core/fileMap";
import { createMeetingActionsAnalyzer, resolveMeetingNotePath } from "../core/meetingActions";
import { type ParentSuggestionsService } from "../core/parentSuggestions";
import { ProviderError } from "../core/providers";
import { suggestCategories } from "../core/categorize";
import { tidyCompressor, TidyListError, tidyListText, unifiedDiff } from "../core/tidyList";
import { RegistryConflictError } from "../core/registry";
import { assertGitIgnored, atomicTempName, ensureDirGitIgnored, inspectRawPathGitAsync, PathSafetyError, readText, resolveSafePath } from "../core/safety";
import { type SecretsStore } from "../core/secrets";
import { type SettingsStore } from "../core/settings";
import { getKv, setKv } from "../core/state";
import { applyTriage, TriageError } from "../core/triage";
import { DryRunError, type OpenWhisprWatcher, ReassignError } from "../ingest/openwhispr/watcher";
import { ThreadsError, type ThreadService } from "../threads/service";
import { type FeatureUsage } from "../usage/features";
import { type UsageHistory } from "../usage/history";
import { type UsageLimits } from "../usage/limits";
import { type VoiceDispatcher } from "../voice/dispatch";
import { type EventHub } from "./events";

type ProviderRunRow = { id: number; occurred_at: number; task: string; provider: string; model: string; duration_ms: number;
  input_tokens: number | null; output_tokens: number | null; status: string; error_kind: string | null };

export const VERSION = "1.0.0";
const NOTE_MARKDOWN_CAP = 256 * 1024;
export const MAX_BODY_BYTES = 1024 * 1024;

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: ApiError["error"]["code"], message: string) {
    super(message);
  }
}

export type ApiDeps = {
  db: Database;
  settings: SettingsStore;
  watcher: OpenWhisprWatcher;
  dispatcher: VoiceDispatcher;
  secrets: SecretsStore;
  events: EventHub;
  homeDir: string;
  resolveCli: (cli: string) => string | null;
  paBin: () => string | null;
  threads?: ThreadService;
  chatWishes?: ChatWishes;
  parentSuggestions?: ParentSuggestionsService;
  todoSessions?: ReturnType<typeof createTodoSessions>;
  usageLimits?: UsageLimits;
  usageHistory?: UsageHistory;
  featureUsage?: FeatureUsage;
  signal?: AbortSignal;
  log?: (entry: { path: string; status: number; ms: number }) => void;
};

type ServerLike = { timeout(request: Request, seconds: number): void };
type Handler = (request: Request, params: string[], server: ServerLike) => Response | Promise<Response>;

const json = (data: unknown, status = 200) => Response.json(data, { status });

function errorResponse(status: number, code: ApiError["error"]["code"], message: string, details?: unknown) {
  const error: ApiError = { error: { code, message, ...(details === undefined ? {} : { details }) } };
  return json(error, status);
}

async function readBody(request: Request): Promise<string> {
  const tooLarge = () => new HttpError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${MAX_BODY_BYTES} bytes`);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(request: Request): Promise<unknown> {
  const text = await readBody(request);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "VALIDATION_ERROR", "Request body must be JSON");
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const HistoryQuerySchema = z.object({
  q: z.string().default(""),
  type: z.enum(["all", "dictation", "meeting"]).default("all"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

type MeetingRow = {
  note_id: number; title: string | null; note_created_at: string | null; status: NoteSyncStatus; routed_project_id: string | null;
  routed_root: string | null; note_output_path: string | null; route_source: RouteSource | null; attempts: number; last_error: string | null; updated_at: number;
  dismissed: number;
};
// "Don't file" leaves a meeting untracked (`preexisting`); its dismissed triage item keeps it listed and fileable by hand.
const DISMISSED = `(status = 'preexisting' AND EXISTS (SELECT 1 FROM triage_items t WHERE t.note_id = note_sync_state.note_id AND t.status = 'dismissed'))`;
const MEETING_COLUMNS = `note_id, title, note_created_at, status, routed_project_id, routed_root, note_output_path, route_source, attempts, last_error, updated_at, ${DISMISSED} AS dismissed`;

type ProjectNames = (id: string | null, root: string | null) => { name: string | null; root: string | null };

// Rows filed before routed_root existed take their route's root, so the app can still confine the path.
const toMeeting = (row: MeetingRow, project: ProjectNames): MeetingHistoryDto => {
  const { name, root } = project(row.routed_project_id, row.routed_root);
  return {
    noteId: row.note_id, title: row.title, noteCreatedAt: row.note_created_at, status: row.status,
    routedProjectId: row.routed_project_id, projectName: name, projectRoot: root, noteOutputPath: row.note_output_path,
    routeSource: row.route_source ?? null, attempts: row.attempts, lastError: row.last_error, updatedAt: row.updated_at,
    dismissed: row.dismissed === 1,
  };
};

function parseCandidates(text: string): string[] {
  try {
    return z.array(z.string()).catch([]).parse(JSON.parse(text));
  } catch {
    return [];
  }
}

export function createApi(deps: ApiDeps) {
  const { db, settings, watcher, dispatcher, secrets, events, homeDir } = deps;
  const startedAt = performance.now();
  const allowedRoots = () => getConfiguredRoots(settings.get().config).map((root) => expandHome(root, homeDir));

  async function routesResponse() {
    const roots = allowedRoots();
    const routes = watcher.registry.routes();
    const etag = settings.etag();
    const pathStatus = await Promise.all(routes.map(async (route) => {
      const root = expandHome(route.root_path, homeDir);
      let confined = false;
      let rawGitSafe = false;
      let message: string | null = null;
      const notes: string[] = [];
      let effectiveInvalid: { kind: string; path: string; reason: string }[] = [];
      try {
        resolveSafePath(root, root, roots, homeDir);
        confined = true;
        const effective = watcher.registry.effectiveMap(route.id, true);
        effectiveInvalid = effective?.invalid ?? [];
        if (effective?.configError) {
          notes.push(effective.configError);
        } else if (effective && (!effective.raw_transcripts.valid || !effective.raw_transcripts.absPath)) {
          if (effectiveInvalid.length === 0) notes.push(effective.raw_transcripts.reason ?? "Invalid raw transcripts path");
        } else {
          const probeDir = effective?.raw_transcripts.absPath ?? join(root, route.raw_transcripts_dir);
          rawGitSafe = (await inspectRawPathGitAsync(join(probeDir, "openwhispr-0.md"), deps.signal)).kind === "safe";
          if (!rawGitSafe) notes.push("Raw transcripts directory is not yet ignored by Git");
        }
      } catch (error) {
        notes.push(error instanceof Error ? error.message : "Path check failed");
      }
      for (const entry of effectiveInvalid) {
        notes.push(`Invalid ${entry.kind} "${entry.path}": ${entry.reason}`);
      }
      if (notes.length > 0) message = notes.join("; ");
      return { routeId: route.id, exists: isDirectory(root), confined, rawGitSafe, message: watcher.registry.routeIssue(route) ?? message };
    }));
    if (deps.signal?.aborted) throw new HttpError(500, "INTERNAL_ERROR", "Shutting down");
    return RoutesResponseSchema.parse({ routes, etag, pathStatus });
  }

  const meetingById = db.query<MeetingRow, [number]>(`SELECT ${MEETING_COLUMNS} FROM note_sync_state WHERE note_id = ?`);
  const analyzeMeetingActions = createMeetingActionsAnalyzer(watcher.complete);

  const projectNames = (): ProjectNames => {
    return (id, root) => {
      if (!id) return { name: null, root };
      const match = watcher.registry.resolve(id, root);
      const projectRoot = root ?? (match ? expandHome(match.route.root_path, homeDir) : null);
      return { name: match ? match.route.name ?? match.route.id : root ? basename(root) : id, root: projectRoot };
    };
  };

  function meetingRoot(recordedRoot: string | null, route: ProjectRoute | undefined, roots: string[]): string | null {
    const configuredRoot = route && settings.get().routes.routes.find(({ id }) => id === route.id)?.root_path;
    const filedRoot = recordedRoot ?? configuredRoot ?? route?.root_path;
    if (!filedRoot) return null;
    try {
      const lexical = normalizeLexical(filedRoot, homeDir);
      if (!isPlainPath(lexical, "dir")) return null;
      const root = resolveSafePath(filedRoot, filedRoot, roots, homeDir);
      return recordedRoot !== null && root !== lexical ? null : root;
    } catch {
      return null;
    }
  }

  // Discovered projects can leave the catalog, so the root recorded at filing time wins over the route.
  function noteMarkdown(row: MeetingRow): string | null {
    if (!row.note_output_path) return null;
    const legacy = row.routed_root === null && row.routed_project_id ? watcher.registry.resolve(row.routed_project_id) : undefined;
    const roots = allowedRoots();
    const root = meetingRoot(row.routed_root, legacy?.route, roots);
    if (!root || (legacy && legacy.root !== root)) return null;
    try {
      const path = resolveMeetingNotePath(row.note_output_path, root, roots, homeDir);
      if (!path) return null;
      const text = readText(path);
      if (text === undefined) return null;
      const bytes = Buffer.from(text);
      return bytes.length > NOTE_MARKDOWN_CAP ? bytes.subarray(0, NOTE_MARKDOWN_CAP).toString("utf8") : text;
    } catch {
      return null;
    }
  }

  function noteIdParam(value: string | undefined): number {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, "NOT_FOUND", "Unknown meeting");
    return id;
  }

  async function updateSettings<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpError || error instanceof z.ZodError || error instanceof RegistryConflictError) throw error;
      throw new HttpError(400, "VALIDATION_ERROR", error instanceof Error ? error.message : "Invalid settings");
    }
  }

  function doctor() {
    const { config } = settings.get();
    const checks: { id: string; label: string; ok: boolean; detail: string }[] = [];
    try {
      db.query("SELECT 1").get();
      checks.push({ id: "state_db", label: "State database", ok: true, detail: "Readable" });
    } catch {
      checks.push({ id: "state_db", label: "State database", ok: false, detail: "Unreadable" });
    }
    for (const id of config.providers.chain) {
      const definition = config.providers.definitions[id];
      if (!definition.enabled) continue;
      const found = deps.resolveCli(definition.cli_path) !== null;
      checks.push({ id: `provider:${id}`, label: `${id} CLI`, ok: found, detail: found ? "Found" : `${definition.cli_path} not found` });
    }
    const dbPath = expandHome(config.openwhispr.db_path, homeDir);
    const openwhispr = !config.openwhispr.enabled || existsSync(dbPath);
    checks.push({ id: "openwhispr_db", label: "OpenWhispr database", ok: openwhispr,
      detail: config.openwhispr.enabled ? (openwhispr ? "Found" : "Not found") : "Ingest disabled" });
    const pa = deps.paBin() !== null;
    checks.push({ id: "pa_cli", label: "pa CLI", ok: pa, detail: pa ? "Found" : "Not found (needed for Terminal launches)" });
    return DoctorResponseSchema.parse({ checks });
  }

  const activityApi = createActivityApi({
    wishAliases: deps.chatWishes?.aliasesForProject,
    db,
    registry: watcher.registry,
    locks: watcher.locks,
    allowedRoots,
    homeDir,
    hasOpenEditor: (projectRoot) => Boolean(todoSessions.hasActive() || deps.chatWishes?.isEditing(projectRoot)),
    meetingTitle: (noteId) => meetingById.get(noteId)?.title ?? null,
  });

  const threadsService = () => {
    if (!deps.threads) throw new HttpError(503, "UNAVAILABLE", "Threads are not available");
    return deps.threads;
  };
  const threadCall = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ThreadsError) {
        const code = ({ 403: "SANDBOXED", 404: "NOT_FOUND", 409: "CONFLICT", 503: "UNAVAILABLE" } as const)[error.status];
        throw new HttpError(error.status, code, error.message);
      }
      throw error;
    }
  };

  // Toggles read false on any doubt, so both usage endpoints fail closed.
  function usageSettings(): UsageSettings {
    try {
      const { insights } = settings.get().config;
      return { subscriptionUsage: insights.subscription_usage === true, agentUsageHistory: insights.agent_usage_history === true };
    } catch {
      return { subscriptionUsage: false, agentUsageHistory: false };
    }
  }

  const EditSession = z.string().regex(/^[\w-]{8,64}$/);
  const ChatWishEditSchema = z.object({
    root: z.string(),
    session: EditSession,
    revision: z.string().max(64).nullable(),
    edit: WishEditSchema,
  });

  const TodoEditRequestSchema = z.object({
    root: z.string(),
    session: EditSession,
    revision: z.string().max(64),
    file: z.string().min(1).optional(),
    strictRevision: z.boolean().optional(),
    edit: TodoEditSchema,
  });
  const SheetText = z.string().max(MAX_BODY_BYTES);
  const SheetChange = z.union([SheetText, SheetOperationSchema]);
  const WishesFileRequestSchema = z.object({ root: z.string(), session: EditSession, revision: z.string().max(64).nullable(), text: SheetChange });
  const TodosFileRequestSchema = z.object({ root: z.string(), session: EditSession, revision: z.string().max(64), text: SheetChange, file: z.string().min(1).optional() });
  // One session covers the whole To-dos view, so "All projects" edits several files under one editor.
  const todoSessions = deps.todoSessions ?? createTodoSessions();
  const revisionSnapshots = createRevisionSnapshots();
  // As for the meeting pipeline, a todos path that fails confinement or write policy is read-only or skipped.
  function todoTarget(
    project: { projectId: string; root: string; todosPath: string; effectiveMap?: EffectiveMap },
    roots: string[],
    relPath?: string,
  ) {
    const targetRel = relPath ?? project.todosPath;
    if (project.effectiveMap) {
      const entry =
        targetRel === project.effectiveMap.todo_target.path
          ? project.effectiveMap.todo_target
          : project.effectiveMap.todos.find((item) => item.path === targetRel) ?? project.effectiveMap.todo_target;
      const decision = classifyListWrite(entry, (rel) => watcher.registry.isFileWriteAllowed(project.projectId, rel));
      if (decision.writable) return { path: decision.absPath, redirected: Boolean(project.effectiveMap.configError) };
      if (decision.readable && decision.absPath) return { path: decision.absPath, redirected: true };
      if (entry.reason === "Path is a symlink") {
        const path = resolveSafePath(join(project.root, entry.path), project.root, roots, homeDir);
        return { path, redirected: true };
      }
      throw new PathSafetyError(decision.reason);
    }
    const path = resolveSafePath(join(project.root, targetRel), project.root, roots, homeDir);
    return { path, redirected: path !== join(resolveSafePath(project.root, project.root, roots, homeDir), targetRel) };
  }
  // The writable todos file an app edit targets: `file` as items list it, or the project's own file.
  function todoWriteTarget(project: { projectId: string; root: string }, requestedFile: string | undefined) {
    try {
      const roots = allowedRoots();
      const freshMap = watcher.registry.effectiveMap(project.projectId, true);
      if (!freshMap || freshMap.configError) return null;
      const entry = requestedFile
        ? freshMap.todos.find((item) => item.path === requestedFile) ?? (freshMap.todo_target.path === requestedFile ? freshMap.todo_target : null)
        : freshMap.todo_target;
      if (!entry) return "unknown_file" as const;
      const decision = classifyListWrite(entry, (rel) => watcher.registry.isFileWriteAllowed(project.projectId, rel));
      if (!decision.writable) return null;
      return { path: decision.absPath, relPath: decision.relPath, file: entry.path, listed: join(project.root, entry.path), policy: decision.policy, roots, freshMap };
    } catch {
      return null;
    }
  }
  function todoLogItem(info: TodoEditAppliedInfo, file: string): LogItem {
    if (info.kind === "todo.add") {
      return { id: info.itemId, kind: "todo.add", file, text: info.text, ...(info.status && info.status !== "open" ? { status: info.status } : {}), noteId: info.noteId };
    }
    if (info.kind === "todo.delete" || info.kind === "todo.restore") return { id: info.itemId, kind: info.kind, file, text: info.text };
    return { id: info.itemId, kind: "todo.set", file, text: info.text, done: info.done, ...(info.status ? { status: info.status } : {}) };
  }
  // Counts each raw pa marker id per listed to-do file, before parsing makes copied ids unique.
  function countRawMarkers(counts: Map<string, Map<string, number>>, listedPath: string, text: string): void {
    const perFile = new Map<string, number>();
    for (const { marker } of parseTodoLines(text, "Todos file").tasks) {
      if (marker?.id) perFile.set(marker.id, (perFile.get(marker.id) ?? 0) + 1);
    }
    counts.set(listedPath, perFile);
  }

  function markDerivedTodos(project: TodosProject, rawMarkers: ReadonlyMap<string, ReadonlyMap<string, number>>): TodosProject {
    const derived = listDerivedItems(db, project.projectId);
    const userAdded = listUserAddedItems(db, project.projectId);
    if (derived.size === 0 && userAdded.size === 0) return project;
    // A marker copied onto a second row, in any of the project's files, is the user's doing, so no copy is marked.
    const files = new Set([project.path, ...project.items.map((item) => (item.file ? join(project.root, item.file) : project.path))]);
    const copies = (id: string) => [...files].reduce((sum, path) => sum + (rawMarkers.get(path)?.get(id) ?? 0), 0);
    return {
      ...project,
      items: project.items.map((item) => {
        if (copies(item.id) !== 1) return item;
        const from = derivedTodoFrom(derived, item.id, { text: item.text, note: item.note, wishIds: item.linkedWishIds, coverage: item.wishCoverage });
        const origin = itemOrigin(derived, userAdded, item.id);
        return { ...item, ...(from ? { derivedFrom: from } : {}), ...(origin ? { origin } : {}) };
      }),
    };
  }

  function todoProjects(fresh = false) {
    const seen = new Set<string>();
    const registryById = new Map(watcher.registry.list(fresh).map((entry) => [entry.id, entry]));
    return watcher.projects(fresh).flatMap(({ route, root, effectiveMap }) => {
      const projectRoot = root ?? expandHome(route.root_path, homeDir);
      if (seen.has(projectRoot)) return [];
      seen.add(projectRoot);
      const todoFiles = effectiveMap
        ? [...new Set([effectiveMap.todo_target.path, ...effectiveMap.todos.map((entry) => entry.path)])]
        : [route.todos_path];
      const reg = registryById.get(route.id);
      return [{
        projectId: route.id,
        name: route.name ?? route.id,
        root: projectRoot,
        todosPath: route.todos_path,
        todoFiles,
        effectiveMap,
        parentId: reg?.parent ?? null,
        parentOverride: reg?.parentOverride ?? null,
      }];
    });
  }

  function chatWishesDeps() {
    if (!deps.chatWishes) throw new HttpError(404, "NOT_FOUND", "Not found");
    return deps.chatWishes;
  }

  const automationSettings = () => ({ chatWishes: settings.get().config.automations.chat_wishes.enabled,
    meetingSync: settings.get().config.openwhispr.enabled });
  const objectAt = (raw: Record<string, unknown>, key: string): Record<string, unknown> => {
    const value = raw[key];
    return typeof value === "object" && value !== null ? { ...value } : {};
  };

  type HealthRow = { provider_id: ProviderId; cooldown_until: number | null; consecutive_failures: number;
    last_error_kind: ProviderErrorKind | null; last_error_message: string | null; last_success_at: number | null; updated_at: number };
  const providerHealth = () => db.query<HealthRow, []>("SELECT * FROM provider_health ORDER BY provider_id").all().map((row) => ({
    providerId: row.provider_id, cooldownUntil: row.cooldown_until, consecutiveFailures: row.consecutive_failures,
    lastErrorKind: row.last_error_kind, lastErrorMessage: row.last_error_message, lastSuccessAt: row.last_success_at,
    updatedAt: row.updated_at,
  }));

  const table: [string, RegExp, Handler][] = [
    ["GET", /^\/api\/health$/, () => json(HealthResponseSchema.parse({
      ok: true, version: VERSION, pid: process.pid, uptimeMs: performance.now() - startedAt,
      onboardingCompleted: getKv(db, "onboarding_completed") === "1", providers: providerHealth(),
    }))],
    ["POST", /^\/api\/onboarding\/complete$/, () => {
      setKv(db, "onboarding_completed", "1");
      return json({ ok: true });
    }],
    ["GET", /^\/api\/config$/, () => json({ config: settings.get().config })],
    ["PUT", /^\/api\/config$/, async (request) => {
      const body = await readJson(request);
      const next = await updateSettings(() => settings.updateConfig(body));
      return json({ config: next.config });
    }],
    ["GET", /^\/api\/routes$/, async () => json(await routesResponse())],
    ["PUT", /^\/api\/routes$/, async (request) => {
      const body = await readJson(request);
      const ifMatch = request.headers.get("if-match")?.replace(/^(?:W\/)?"|"$/g, "");
      let previous: ProjectRoute[] = [];
      await updateSettings(() => settings.updateRoutes((validate) => {
        if (ifMatch !== settings.etag()) throw new HttpError(409, "CONFLICT", "Routes changed; reload and retry");
        previous = watcher.registry.routes();
        const candidate = validate(body);
        const conflict = watcher.registry.checkRoutes(previous, candidate.routes.routes, candidate);
        if (conflict) throw new HttpError(409, "CONFLICT", conflict);
        return candidate;
      }, true, (written) => {
        watcher.registry.applyRoutes(previous, written.routes.routes, written);
      }, {
        beforeWrite: (candidate) => watcher.registry.stageRoutes(previous, candidate.routes.routes, candidate),
        onRollback: () => watcher.registry.clearPendingRoutes(),
      }));
      return json(await routesResponse());
    }],
    ["GET", /^\/api\/secrets\/status$/, () => json(SecretsStatusSchema.parse(secrets.status()))],
    ["GET", /^\/api\/inbox$/, () => {
      const triage = db.query<{ id: string; note_id: number; summary: string; suggested_new_folder_slug: string;
        candidates_json: string; reason: string; status: "pending"; created_at: number; kind: TriageKind;
        title: string | null; confidence: number; filed_project_id: string | null }, []>(`SELECT t.id, t.note_id, t.summary,
        t.suggested_new_folder_slug, t.candidates_json, t.reason, t.status, t.created_at, t.kind, n.title, t.confidence, t.filed_project_id
        FROM triage_items t JOIN note_sync_state n ON n.note_id = t.note_id WHERE t.status = 'pending' ORDER BY t.created_at`).all().map((row) => {
        const candidateProjectIds = parseCandidates(row.candidates_json);
        return {
          id: row.id, noteId: row.note_id, summary: row.summary, suggestedNewFolderSlug: row.suggested_new_folder_slug,
          candidateProjectIds, reason: row.reason, status: row.status, createdAt: row.created_at,
          kind: row.kind, title: row.title, confidence: row.confidence,
          candidates: projectSummaries((id) => watcher.registry.resolve(id), candidateProjectIds), filedProjectId: row.filed_project_id,
        };
      });
      const downloads = db.query<{ id: string; file_path: string; file_size: number; where_from: string | null;
        suggested_project_id: string | null; suggested_dest_dir: string | null; suggested_filename: string | null;
        resolved_path: string | null; confidence: number; reason: string | null; status: "pending"; created_at: number }, []>(
        `SELECT * FROM download_suggestions WHERE status = 'pending' ORDER BY created_at`).all().map((row) => ({
        id: row.id, filePath: row.file_path, fileSize: row.file_size, whereFrom: row.where_from,
        suggestedProjectId: row.suggested_project_id, suggestedDestDir: row.suggested_dest_dir,
        suggestedFilename: row.suggested_filename, resolvedPath: row.resolved_path, confidence: row.confidence,
        reason: row.reason, status: row.status, createdAt: row.created_at,
      }));
      const talkbacks = db.query<{ id: string; source: string; title: string; raw_text: string; spoken_text: string | null;
        created_at: number }, []>(`SELECT id, source, title, raw_text, spoken_text, created_at FROM deferred_talkbacks
        WHERE resolved_at IS NULL ORDER BY created_at`).all().map((row) => ({
        id: row.id, source: row.source, title: row.title, rawText: row.raw_text, spokenText: row.spoken_text, createdAt: row.created_at,
      }));
      const names = projectNames();
      const failedMeetings = db.query<MeetingRow, []>(`SELECT ${MEETING_COLUMNS} FROM note_sync_state WHERE status = 'failed'
        ORDER BY updated_at DESC`).all().map((row) => toMeeting(row, names));
      return json(InboxResponseSchema.parse({ triage, downloads, talkbacks, failedMeetings }));
    }],
    ["GET", /^\/api\/history$/, (request) => {
      const query = HistoryQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
      const names = projectNames();
      const meetings = query.type === "dictation" ? [] : db.query<MeetingRow, [string, number, number]>(`SELECT ${MEETING_COLUMNS}
        FROM note_sync_state WHERE (status != 'preexisting' OR ${DISMISSED}) AND (?1 = '' OR instr(lower(COALESCE(title, '')), lower(?1)) > 0)
        ORDER BY updated_at DESC, note_id DESC LIMIT ?2 OFFSET ?3`).all(query.q, query.limit, query.offset)
        .map((row) => ({ ...toMeeting(row, names), waiting: watcher.waiting(row.note_id) }));
      return json(HistoryResponseSchema.parse({ dictations: [], meetings }));
    }],
    ["GET", /^\/api\/meetings\/projects$/, () => json(MeetingsProjectsResponseSchema.parse({
      projects: watcher.projects().map(({ route, source }) => ({ id: route.id, name: route.name ?? route.id, source })),
    }))],
    ["POST", /^\/api\/meetings\/dry-run$/, async (request, _params, server) => {
      const body = MeetingsDryRunSchema.parse(await readJson(request));
      server.timeout(request, 0);
      try {
        return json(MeetingsDryRunResponseSchema.parse(await watcher.dryRun(body)));
      } catch (error) {
        if (error instanceof DryRunError) throw new HttpError(503, "UNAVAILABLE", error.message);
        if (error instanceof ProviderError) throw new HttpError(503, "UNAVAILABLE", "Meeting classification is unavailable");
        throw error;
      }
    }],
    ["GET", /^\/api\/meetings\/(\d+)$/, (_request, [id]) => {
      const row = meetingById.get(noteIdParam(id));
      if (!row) throw new HttpError(404, "NOT_FOUND", "Unknown meeting");
      return json(MeetingDetailResponseSchema.parse({ meeting: toMeeting(row, projectNames()), noteMarkdown: noteMarkdown(row),
        waiting: watcher.waiting(row.note_id) }));
    }],
    ["POST", /^\/api\/meetings\/(\d+)\/actions$/, async (request, [id], server) => {
      const { refresh } = MeetingActionsRequestSchema.parse(await readJson(request));
      const noteId = noteIdParam(id);
      const row = meetingById.get(noteId);
      if (!row) throw new HttpError(404, "NOT_FOUND", "Unknown meeting");
      const unfiled = () => new HttpError(404, "NOT_FOUND", "Meeting is not filed to an available project");
      if (!row.routed_project_id || (row.status !== "done" && !row.note_output_path)) throw unfiled();
      const roots = allowedRoots();
      const recordedRoot = meetingRoot(row.routed_root, undefined, roots);
      if (row.routed_root !== null && !recordedRoot) throw unfiled();
      const match = watcher.registry.resolve(row.routed_project_id, row.routed_root, true);
      const root = recordedRoot ?? meetingRoot(null, match?.route, roots);
      if (!root || (!recordedRoot && match?.root !== root)) throw unfiled();
      const catalogProject = match?.root === root ? match : undefined;
      const route = catalogProject?.route ?? ProjectRouteSchema.parse({ id: row.routed_project_id, root_path: root, name: basename(root) });
      const effectiveMap = catalogProject?.effectiveMap;
      const rawMarkerCounts = new Map<string, number>();
      const [project] = listTodos([{
        root, projectId: route.id, name: route.name ?? route.id, todosPath: effectiveMap?.todo_target.path ?? route.todos_path,
        todoFiles: effectiveMap ? [...new Set([effectiveMap.todo_target.path, ...effectiveMap.todos.map((item) => item.path)])] : undefined,
        effectiveMap,
      }], {
        // Keep uncataloged projects visible as read-only until a verified write policy exists.
        target: (project, relPath) => {
          const target = todoTarget(project, roots, relPath);
          return effectiveMap ? target : { ...target, redirected: true };
        },
        read: readTodos,
        meeting: () => null,
        onFileRead: (_listedPath, _revision, text) => {
          for (const { marker } of parseTodoLines(text, "Todos file").tasks) {
            if (marker?.id) rawMarkerCounts.set(marker.id, (rawMarkerCounts.get(marker.id) ?? 0) + 1);
          }
        },
      });
      const duplicateMarkerIds = new Set(
        [...rawMarkerCounts.entries()].filter(([, count]) => count > 1).map(([markerId]) => markerId),
      );
      const storedItems = getLatestStoredEventForSource(db, route.id, "meeting", String(noteId))?.items;
      const excludedTodoTexts = listInactiveMeetingTodoTexts(db, route.id, noteId);
      server.timeout(request, 0);
      try {
        return json(await analyzeMeetingActions({
          noteId, title: row.title, noteCreatedAt: sqliteUtcToIso(row.note_created_at), project: project!,
          summaryPath: row.note_output_path ?? join(effectiveMap?.meetings.absPath ?? join(root, route.notes_dir), `openwhispr-${noteId}.md`),
          allowedRoots: roots, homeDir, storedItems, excludedTodoTexts, duplicateMarkerIds, refresh, signal: request.signal,
        }));
      } catch (error) {
        if (error instanceof ProviderError) throw new HttpError(503, "UNAVAILABLE", "Meeting action analysis is unavailable");
        throw error;
      }
    }],
    ["POST", /^\/api\/meetings\/sync$/, async (request) => {
      const body = MeetingsSyncSchema.parse(await readJson(request));
      return json(MeetingsSyncResponseSchema.parse(await watcher.sync(body)));
    }],
    ["POST", /^\/api\/meetings\/(\d+)\/retry$/, async (_request, [id]) => {
      const status = await watcher.retry(noteIdParam(id));
      if (status === undefined) throw new HttpError(404, "NOT_FOUND", "Unknown meeting");
      return json({ status, filingOff: !settings.get().config.openwhispr.enabled });
    }],
    ["POST", /^\/api\/meetings\/(\d+)\/reassign$/, async (request, [id], server) => {
      const noteId = noteIdParam(id);
      const body = MeetingReassignRequestSchema.parse(await readJson(request));
      if (!meetingById.get(noteId)) throw new HttpError(404, "NOT_FOUND", "Unknown meeting");
      server.timeout(request, 0);
      try {
        const result = await watcher.reassignMeeting(noteId, body, {
          hasOpenTodoSession: () => todoSessions.hasActive(),
          hasOpenWishSession: (root) => Boolean(deps.chatWishes?.isEditing(root)),
        });
        const updated = meetingById.get(noteId);
        if (!updated) throw new HttpError(404, "NOT_FOUND", "Unknown meeting");
        return json(MeetingReassignResponseSchema.parse({
          ok: true,
          meeting: toMeeting(updated, projectNames()),
          ...(result.warning ? { warning: result.warning } : {}),
        }));
      } catch (error) {
        if (error instanceof HttpError || error instanceof z.ZodError) throw error;
        if (error instanceof ReassignError) {
          throw new HttpError(error.status, error.status === 404 ? "NOT_FOUND" : "CONFLICT", error.message);
        }
        if (error instanceof TriageError || error instanceof PathSafetyError) {
          throw new HttpError(409, "CONFLICT", error.message);
        }
        if (error instanceof ProviderError) {
          throw new HttpError(503, "UNAVAILABLE", "Meeting synthesis is unavailable");
        }
        throw error;
      }
    }],
    ["POST", /^\/api\/triage\/([^/]+)\/apply$/, async (request, [encodedId = ""], server) => {
      let id: string;
      try {
        id = decodeURIComponent(encodedId);
      } catch {
        throw new HttpError(400, "VALIDATION_ERROR", "Invalid triage ID");
      }
      const input = await readJson(request);
      if (!watcher.pendingById(id)) throw new HttpError(404, "NOT_FOUND", "Unknown triage item");
      server.timeout(request, 0);
      try {
        const result = await applyTriage({ watcher, settings, id, input, homeDir });
        return json({ status: result.status, ...("route" in result ? { route: result.route } : {}),
          ...("warning" in result ? { warning: result.warning } : {}) });
      } catch (error) {
        if (error instanceof z.ZodError) throw error;
        const message = error instanceof TriageError || error instanceof PathSafetyError ? error.message : "Triage failed";
        throw new HttpError(409, "CONFLICT", message);
      }
    }],
    ["POST", /^\/api\/voice\/dispatch$/, async (request) => {
      const { text } = VoiceDispatchRequestSchema.parse(await readJson(request));
      return json(VoiceDispatchResponseSchema.parse(await dispatcher.dispatch(text)));
    }],
    ["POST", /^\/api\/voice\/launch\/([^/]+)\/consume$/, (_request, [id = ""]) => {
      const entry = dispatcher.consume(id);
      if (entry === "unknown") throw new HttpError(404, "NOT_FOUND", "Unknown or expired launch");
      if (entry === "unconfined") throw new HttpError(409, "CONFLICT", "Launch directory is outside the configured roots");
      return json(VoiceLaunchConsumeResponseSchema.parse(entry));
    }],
    ["GET", /^\/api\/providers$/, () => {
      const { config } = settings.get();
      return json(ProvidersResponseSchema.parse({
        definitions: config.providers.definitions, chain: config.providers.chain, untrusted: getUntrustedProviders(config),
        health: providerHealth(),
      }));
    }],
    ["POST", /^\/api\/providers\/([^/]+)\/reset$/, (_request, [id]) => {
      const provider = ProviderIdSchema.safeParse(id);
      if (!provider.success) throw new HttpError(404, "NOT_FOUND", "Unknown provider");
      db.run(`UPDATE provider_health SET cooldown_until = NULL, consecutive_failures = 0, last_error_kind = NULL,
        last_error_message = NULL, updated_at = ? WHERE provider_id = ?`, [Date.now(), provider.data]);
      events.notify({ type: "provider.health", providerId: provider.data, cooldownUntil: null, errorKind: null });
      return json({ ok: true });
    }],
    ["GET", /^\/api\/doctor$/, () => json(doctor())],
    ["GET", /^\/api\/threads$/, async () => json(ThreadsResponseSchema.parse(await threadCall(() => threadsService().list())))],
    ["POST", /^\/api\/threads$/, async (request) => {
      const { root, text } = ThreadStartRequestSchema.parse(await readJson(request));
      return json(ThreadSendResponseSchema.parse(await threadCall(() => threadsService().startThread(root, text))));
    }],
    ["PUT", /^\/api\/threads\/voice-target$/, async (request) => {
      const { threadId } = VoiceTargetRequestSchema.parse(await readJson(request));
      return json({ voiceTarget: VoiceTargetSchema.nullable().parse(await threadCall(() => threadsService().setVoiceTarget(threadId))) });
    }],
    ["GET", /^\/api\/threads\/([^/]+)$/, async (_request, [id = ""]) =>
      json(ThreadDetailResponseSchema.parse(await threadCall(() => threadsService().detail(decodeURIComponent(id)))))],
    ["POST", /^\/api\/threads\/([^/]+)\/messages$/, async (request, [id = ""]) => {
      const { text } = ThreadSendRequestSchema.parse(await readJson(request));
      return json(ThreadSendResponseSchema.parse(await threadCall(() => threadsService().sendMessage(decodeURIComponent(id), text))));
    }],
    ["PUT", /^\/api\/threads\/([^/]+)\/category$/, async (request, [id = ""]) => {
      const { categoryId } = CategoryAssignSchema.parse(await readJson(request));
      await threadCall(() => threadsService().assignCategory(decodeURIComponent(id), categoryId));
      return json({ ok: true });
    }],
    ["GET", /^\/api\/thread-categories$/, (request) => {
      const projectId = new URL(request.url).searchParams.get("projectId") ?? undefined;
      return json(CategoriesResponseSchema.parse({ categories: threadsService().categories(projectId) }));
    }],
    ["POST", /^\/api\/thread-categories$/, async (request) => {
      const { projectId, name } = CategoryCreateSchema.parse(await readJson(request));
      return json(ThreadCategorySchema.parse(await threadCall(() => threadsService().createCategory(projectId, name))), 201);
    }],
    ["PATCH", /^\/api\/thread-categories\/([^/]+)$/, async (request, [id = ""]) => {
      const patch = CategoryPatchSchema.parse(await readJson(request));
      return json(ThreadCategorySchema.parse(await threadCall(() => threadsService().updateCategory(decodeURIComponent(id), patch))));
    }],
    ["DELETE", /^\/api\/thread-categories\/([^/]+)$/, async (_request, [id = ""]) => {
      await threadCall(() => threadsService().deleteCategory(decodeURIComponent(id)));
      return json({ ok: true });
    }],
    ["GET", /^\/api\/todos$/, () => withCanonicalMemo(() => {
      const roots = allowedRoots();
      const rawMarkers = new Map<string, Map<string, number>>();
      const projects = todoProjects(true);
      const parents = new Map(projects.map(p => [p.projectId, p.parentId]));
      const cache = new Map<string, Map<string, string>>();
      function resolveLinks(project: TodosProject) {
        if (!deps.chatWishes || !project.items.some(i => i.linkedWishIds.length)) return project;
        const seen = new Set<string>();
        const aliases = new Map<string, string>();
        for (let id: string | null | undefined = project.projectId; id && !seen.has(id); id = parents.get(id)) {
          seen.add(id);
          const map = cache.get(id) ?? deps.chatWishes.aliasesForProject(id);
          cache.set(id, map);
          for (const [old, current] of map) if (!aliases.has(old)) aliases.set(old, current);
        }
        if (!aliases.size) return project;
        return { ...project, items: project.items.map(item => ({
          ...item, linkedWishIds: [...new Set(item.linkedWishIds.map(id => aliases.get(id) ?? id))],
        })) };
      }
      return json(TodosResponseSchema.parse({
        version: 1,
        observedAt: new Date().toISOString(),
        projects: listTodos(projects, {
          target: (project, relPath) => todoTarget(project, roots, relPath),
          read: readTodos,
          meeting: (noteId) => {
            const row = meetingById.get(noteId);
            return row ? { title: row.title, createdAt: sqliteUtcToIso(row.note_created_at) } : null;
          },
          onFileRead: (listedPath, revision, text) => {
            revisionSnapshots.record(listedPath, revision, text);
            countRawMarkers(rawMarkers, listedPath, text);
          },
          onMultiFileRead: (primaryPath, primaryRev, secTexts) => revisionSnapshots.recordSecondaryTexts(primaryPath, primaryRev, secTexts),
        }).map((project) => markDerivedTodos(project, rawMarkers)).map(resolveLinks),
      }));
    })],
    ["POST", /^\/api\/todos\/edit\/(begin|touch|end)$/, async (request, [action = ""]) => {
      const { session } = z.object({ session: EditSession }).parse(await readJson(request));
      if (action === "end") {
        todoSessions.end(session);
        if (!todoSessions.hasActive()) void watcher.writer.sweepAll().catch(() => {});
        return json({ ok: true });
      }
      const result = action === "touch" ? (todoSessions.renew(session) ? "ok" : "not_editing") : todoSessions.begin(session);
      return result === "ok" ? json({ ok: true }) : json({ error: result }, 409);
    }],
    ["POST", /^\/api\/todos\/items$/, async (request) => {
      const { root, session, revision, file: requestedFile, edit, strictRevision } = TodoEditRequestSchema.parse(await readJson(request));
      const project = todoProjects(true).find((item) => item.root === root);
      if (!project) return json({ error: "unknown_root" }, 404);
      if (!todoSessions.renew(session)) return json({ error: "not_editing" }, 409);
      // A metadata edit only changes how the to-do is shown: record its history without taking ownership.
      const metadataOnly = edit.type === "set" && (edit.waitingOnUser !== undefined || edit.waitingOn !== undefined || edit.snoozedUntil !== undefined || edit.category !== undefined) && edit.done === undefined
        && edit.status === undefined && edit.text === undefined && edit.note === undefined
        && edit.linkedWishIds === undefined && edit.wishCoverage === undefined;
      let addedId: string | undefined;
      let addedFile: string | undefined;
      const result = await watcher.locks.withProject(project.projectId, () => {
        const checkWritable = () => {
          const target = todoWriteTarget(project, requestedFile);
          return target === "unknown_file" ? null : target;
        };
        const resolved = checkWritable();
        if (resolved === null) return "unsupported" as const;
        // Guard against legacy desktop clients omitting `file` when any sibling file had (at `revision`) or currently has a matching task text.
        if (!requestedFile && (edit.type === "set" || edit.type === "delete")) {
          if (revisionSnapshots.hasSecondaryText(resolved.listed, revision, edit.current)) {
            return "stale" as const;
          }
          if (resolved.freshMap.todos.length > 1) {
            for (const sibling of resolved.freshMap.todos) {
              if (sibling.path === resolved.relPath || !sibling.valid || !sibling.absPath) continue;
              try {
                const sibFile = readTodos(sibling.absPath);
                if (!sibFile) continue;
                const sibTasks = parseTodoLines(sibFile.text, "Todos file").tasks;
                if (sibTasks.some((t) => t.text === edit.current)) {
                  return "stale" as const;
                }
              } catch {
                // Ignore unreadable sibling when checking ambiguity.
              }
            }
          }
        }
        const existingIds = getProjectKnownIds(db, project.projectId);
        const mayStampNewId =
          (edit.type === "add" && (edit.noteId !== undefined || (edit.linkedWishIds?.length ?? 0) > 0)) ||
          (edit.type === "set" && ((edit.linkedWishIds?.length ?? 0) > 0 || edit.waitingOnUser !== undefined || typeof edit.waitingOn === "string" || Boolean(edit.snoozedUntil) || Boolean(edit.category)));
        if (mayStampNewId) {
          const seen = new Set([resolved.path]);
          for (const sibling of [resolved.freshMap.todo_target, ...resolved.freshMap.todos]) {
            if (!sibling.valid || !sibling.absPath || seen.has(sibling.absPath)) continue;
            seen.add(sibling.absPath);
            try {
              const file = readTodos(sibling.absPath);
              if (!file) continue;
              for (const { marker } of parseTodoLines(file.text).tasks) if (marker?.id) existingIds.add(marker.id);
            } catch {
              // Indexed IDs are still reserved when a sibling cannot be parsed.
            }
          }
        }
        const adoptOptions = {
          projectRoot: project.root,
          projectId: project.projectId,
          allowedRoots: resolved.roots,
          relPath: resolved.relPath,
          homeDir,
          existingIds,
          isIndexedOwner: watcher.writer.ownerMatcherFor(project.projectId, resolved.relPath),
          adoptOthers: !metadataOnly,
        };
        let pendingStoredEventId: string | undefined;
        const ts = new Date().toISOString();
        const source = { kind: "app" as const, session, occurredAt: ts };
        addedFile = resolved.file;
        return writeTodoEdit(
          resolved.path,
          resolved.listed,
          revision,
          edit,
          () => {
            const again = checkWritable();
            if (!again || again.path !== resolved.path) throw new PathSafetyError("Todos path changed while writing");
            if (again.policy === "pa_folder") assertGitIgnored(resolved.path);
          },
          {
            ...(resolved.policy === "pa_folder"
              ? {
                prepare: () => {
                  const paDir = ensurePersonalAssistantDir(project.root, project.projectId, resolved.roots, homeDir);
                  ensureDirGitIgnored(resolved.path, atomicTempName(), paDir);
                  backupToPaHistory(project.root, project.projectId, resolved.roots, [resolved.path], homeDir);
                },
                beforeWrite: assertGitIgnored,
              }
              : {}),
            adopt: adoptOptions,
            strictRevision,
            snapshots: revisionSnapshots,
            beforeWriteLog: (info) => {
              const storedEventId = crypto.randomUUID();
              const storedEvent: ActivityEvent = { v: 1, eventId: storedEventId, type: "stored", ts, source, items: [todoLogItem(info, resolved.relPath)] };
              appendLogEvents(project.root, project.projectId, resolved.roots, [storedEvent], homeDir);
              indexLogEvents(db, project.projectId, [storedEvent]);
              pendingStoredEventId = storedEventId;
            },
            onWriteAborted: (info) => {
              if (!pendingStoredEventId) return;
              const skippedEvent: ActivityEvent = {
                v: 1,
                eventId: crypto.randomUUID(),
                type: "skipped",
                ts,
                storedEventId: pendingStoredEventId,
                source,
                itemId: info.itemId,
                kind: info.kind,
                file: resolved.relPath,
                reason: "write_aborted",
              };
              appendLogEvents(project.root, project.projectId, resolved.roots, [skippedEvent], homeDir);
              indexLogEvents(db, project.projectId, [skippedEvent]);
            },
            onApplied: (info) => {
              if (info.kind === "todo.add") addedId = info.itemId;
              const status = info.status ?? (info.done !== undefined ? (info.done ? "done" : "open") : undefined);
              const appliedEvent: ActivityEvent = {
                v: 1,
                eventId: crypto.randomUUID(),
                type: "applied",
                ts,
                storedEventId: pendingStoredEventId,
                source,
                itemId: info.itemId,
                kind: info.kind,
                changes: info.changes, relatedWishIds: info.relatedWishIds,
                file: resolved.relPath,
                text: info.text,
                ...(status !== undefined ? { status } : {}),
                ...(info.run ? { run: info.run } : {}),
              };
              appendLogEvents(project.root, project.projectId, resolved.roots, [appliedEvent], homeDir);
              indexLogEvents(db, project.projectId, [appliedEvent]);
            },
          },
        );
      });
      if (result === "ok" && metadataOnly) events.workChanged(["todos"]);
      if (result === "ok") return json(ItemEditResponseSchema.parse(addedId ? { ok: true, itemId: addedId, file: addedFile } : { ok: true }));
      return json({ error: result }, result === "unsupported" ? 422 : 409);
    }],
    ["POST", /^\/api\/todos\/file$/, async (request) => {
      const { root, session, revision, text, file: requestedFile } = TodosFileRequestSchema.parse(await readJson(request));
      const project = todoProjects(true).find((item) => item.root === root);
      if (!project) return json({ error: "unknown_root" }, 404);
      const result = await watcher.locks.withProject(project.projectId, () => {
        if (!todoSessions.renew(session)) return { ok: false, error: "not_editing" } as const;
        const resolved = todoWriteTarget(project, requestedFile);
        if (resolved === "unknown_file") return { ok: false, error: "unknown_file" } as const;
        if (resolved === null) return { ok: false, error: "unsupported", reason: "not_editable" } as const;
        const ts = new Date().toISOString();
        const source = { kind: "app" as const, session, occurredAt: ts };
        let storedEventId: string | undefined;
        const record = (events: ActivityEvent[]) => {
          appendLogEvents(project.root, project.projectId, resolved.roots, events, homeDir);
          indexLogEvents(db, project.projectId, events);
        };
        return writeTodosFile(
          resolved.path,
          resolved.listed,
          revision,
          text,
          () => {
            const again = todoWriteTarget(project, requestedFile);
            if (!again || again === "unknown_file" || again.path !== resolved.path) throw new PathSafetyError("Todos path changed while writing");
            if (again.policy === "pa_folder") assertGitIgnored(resolved.path);
          },
          {
            ...(resolved.policy === "pa_folder"
              ? {
                prepare: () => {
                  const paDir = ensurePersonalAssistantDir(project.root, project.projectId, resolved.roots, homeDir);
                  ensureDirGitIgnored(resolved.path, atomicTempName(), paDir);
                  todoSessions.backupOnce(session, resolved.path, () =>
                    backupToPaHistory(project.root, project.projectId, resolved.roots, [resolved.path], homeDir));
                },
                beforeWrite: assertGitIgnored,
              }
              : {}),
            snapshots: revisionSnapshots,
            restorable: (id, run) => canRestoreRun(db, project.projectId, id, resolved.relPath, run),
            adopt: {
              projectRoot: project.root, projectId: project.projectId, allowedRoots: resolved.roots, relPath: resolved.relPath, homeDir,
              existingIds: getProjectKnownIds(db, project.projectId),
              isIndexedOwner: watcher.writer.ownerMatcherFor(project.projectId, resolved.relPath),
            },
            beforeWriteLog: (infos) => {
              const eventId = crypto.randomUUID();
              record([{ v: 1, eventId, type: "stored", ts, source, items: infos.map((info) => todoLogItem(info, resolved.relPath)) }]);
              storedEventId = eventId;
            },
            onWriteAborted: (infos) => {
              if (!storedEventId) return;
              record(infos.map((info) => ({
                v: 1, eventId: crypto.randomUUID(), type: "skipped", ts, storedEventId, source,
                itemId: info.itemId, kind: info.kind, file: resolved.relPath, reason: "write_aborted",
              })));
            },
            onApplied: (infos) => {
              record(infos.map((info) => {
                const status = info.status ?? (info.done !== undefined ? (info.done ? "done" : "open") : undefined);
                return {
                  v: 1, eventId: crypto.randomUUID(), type: "applied", ts, storedEventId: info.kind === "todo.meta" ? undefined : storedEventId, source, changes: info.changes, relatedWishIds: info.relatedWishIds,
                  itemId: info.itemId, kind: info.kind, file: resolved.relPath, text: info.text, ...(status !== undefined ? { status } : {}), ...(info.run ? { run: info.run } : {}),
                };
              }));
            },
          },
        );
      });
      if (result.ok) {
        if (result.revision !== revision) events.workChanged(["todos"]);
        return json({ revision: result.revision, ...(result.text !== undefined ? { text: result.text } : {}) });
      }
      if (result.error === "unknown_file") return json({ error: "unknown_file" }, 404);
      return result.error === "unsupported" ? json({ error: "unsupported", reason: result.reason }, 422) : json({ error: result.error }, 409);
    }],
    ["POST", /^\/api\/lists\/tidy$/, async (request) => {
      const { root, list, file: requestedFile } = ListTidyRequestSchema.parse(await readJson(request));
      let source: { projectId: string; path: string; relPath: string; revision: string; text: string };
      if (list === "wishes") {
        const found = chatWishesDeps().wishesFileForTidy(root);
        if (found === "unknown_root") throw new HttpError(404, "NOT_FOUND", "Unknown project root");
        if (typeof found === "string") throw new HttpError(409, "CONFLICT", `Wishes file is ${found.replace("_", " ")}`);
        source = found;
      } else {
        const project = todoProjects(true).find((item) => item.root === root);
        if (!project) throw new HttpError(404, "NOT_FOUND", "Unknown project root");
        const resolved = todoWriteTarget(project, requestedFile);
        if (resolved === "unknown_file") throw new HttpError(404, "NOT_FOUND", "Unknown to-do file");
        if (!resolved) throw new HttpError(409, "CONFLICT", "To-do file is not editable");
        const read = readTodos(resolved.path);
        if (!read?.editable) throw new HttpError(409, "CONFLICT", "To-do file is missing or not editable");
        source = { projectId: project.projectId, path: resolved.path, relPath: resolved.relPath, revision: todosRevision(resolved.listed, read.text), text: read.text };
      }
      const sourceTitles = new Map([...listDerivedItems(db, source.projectId)].flatMap(([id, item]) => (item.from.title ? [[id, [item.from.title]] as const] : [])));
      let text: string;
      try {
        text = await tidyListText(source.text, list, { compress: tidyCompressor(watcher.complete, list), sourceTitles });
      } catch (error) {
        if (error instanceof ProviderError) throw new HttpError(503, "UNAVAILABLE", "List cleanup is unavailable");
        if (error instanceof TidyListError) throw new HttpError(409, "CONFLICT", error.message);
        throw error;
      }
      const body: ListTidyResponse = {
        path: source.path, file: source.relPath, revision: source.revision, changed: text !== source.text, text, diff: unifiedDiff(source.text, text, source.relPath),
      };
      return json(body);
    }],
    ["POST", /^\/api\/lists\/categorize$/, async (request) => {
      const { items } = ListCategorizeRequestSchema.parse(await readJson(request));
      let found: Map<string, ItemCategory | null>;
      try {
        found = await suggestCategories(watcher.complete, items);
      } catch (error) {
        if (error instanceof ProviderError) throw new HttpError(503, "UNAVAILABLE", "Categorizing is unavailable");
        throw error;
      }
      const body: ListCategorizeResponse = { categories: [...found].map(([key, category]) => ({ key, category })) };
      return json(body);
    }],
    ["GET", /^\/api\/chat-wishes$/, () => {
      return json(withCanonicalMemo(() => chatWishesDeps().snapshot()));
    }],
    ["POST", /^\/api\/chat-wishes\/fold$/, async (request) => {
      const automation = chatWishesDeps();
      const { root } = z.object({ root: z.string() }).parse(await readJson(request));
      const result = automation.requestFold(root);
      if (result === "accepted") return json({ accepted: true }, 202);
      return json({ error: result }, result === "unknown_root" ? 404 : 409);
    }],
    ["POST", /^\/api\/chat-wishes\/edit\/(begin|touch|end)$/, async (request, [action = ""]) => {
      const automation = chatWishesDeps();
      const { root, session } = z.object({ root: z.string(), session: EditSession }).parse(await readJson(request));
      if (action === "end") {
        return json(automation.endEdit(root, session) === "held_back" ? { ok: true, heldBack: true } : { ok: true });
      }
      const result = action === "touch" ? automation.touchEdit(root, session) : automation.beginEdit(root, session);
      return result === "ok" ? json({ ok: true }) : json({ error: result }, result === "unknown_root" ? 404 : 409);
    }],
    ["POST", /^\/api\/chat-wishes\/(?:wishes|items)$/, async (request) => {
      const automation = chatWishesDeps();
      const { root, session, revision, edit } = ChatWishEditSchema.parse(await readJson(request));
      const registryEntry = watcher.registry.list(true).find((entry) => sameRoot(entry.root, root));
      const lockKey = registryEntry ? registryEntry.id : `root:${root}`;
      let itemId: string | undefined;
      const result = await watcher.locks.withProject(lockKey, () => automation.editWish(root, session, revision, edit, (id) => { itemId = id; }));
      if (result === "ok") {
        events.workChanged(["wishes", "todos"]);
        return json(ItemEditResponseSchema.parse({ ok: true, itemId }));
      }
      return json({ error: result }, result === "unknown_root" ? 404 : result === "unsupported" ? 422 : 409);
    }],
    ["POST", /^\/api\/chat-wishes\/file$/, async (request) => {
      const automation = chatWishesDeps();
      const { root, session, revision, text } = WishesFileRequestSchema.parse(await readJson(request));
      const registryEntry = watcher.registry.list(true).find((entry) => sameRoot(entry.root, root));
      const lockKey = registryEntry ? registryEntry.id : `root:${root}`;
      const result = await watcher.locks.withProject(lockKey, () => automation.writeWishesFile(root, session, revision, text));
      if (result.ok) {
        if (result.revision !== revision) events.workChanged(["wishes", "todos"]);
        return json({ revision: result.revision, ...(result.text !== undefined ? { text: result.text } : {}) });
      }
      if (result.error === "unsupported") return json({ error: "unsupported", reason: result.reason }, 422);
      return json({ error: result.error }, result.error === "unknown_root" ? 404 : 409);
    }],
    ["POST", /^\/api\/chat-wishes\/projects$/, async (request) => {
      const automation = chatWishesDeps();
      const { name, root } = z.object({ name: z.string().max(80), root: z.string().min(1).max(4096) }).parse(await readJson(request));
      const result = automation.addProject(name, root);
      if (result === "ok") events.workChanged(["todos", "wishes"]);
      return result === "ok" ? json({ ok: true }, 201) : json({ error: result }, result === "exists" ? 409 : 400);
    }],
    ["POST", /^\/api\/chat-wishes\/projects\/remove$/, async (request) => {
      const { root } = z.object({ root: z.string() }).parse(await readJson(request));
      if (!chatWishesDeps().removeProject(root)) return json({ error: "unknown_root" }, 404);
      events.workChanged(["todos", "wishes"]);
      return json({ ok: true });
    }],
    ["POST", /^\/api\/projects\/parent$/, async (request) => {
      const { projectId, parentId, reset } = ProjectParentRequestSchema.parse(await readJson(request));
      const nextOverride = reset ? null : (parentId ?? "");
      const decision = watcher.registry.setParentResult(projectId, nextOverride);
      if (!decision.ok) {
        return json({ error: decision.code, reason: decision.reason }, decision.code === "cycle" ? 409 : 404);
      }
      const updated = watcher.registry.list(true).find((entry) => entry.id === projectId);
      deps.parentSuggestions?.reconcileManualParent(projectId, updated?.parent ?? null);
      events.workChanged(["todos", "wishes"]);
      return json(ProjectParentResponseSchema.parse({
        ok: true,
        projectId,
        parentId: updated?.parent ?? null,
        parentOverride: updated?.parentOverride ?? null,
      }));
    }],
    ["GET", /^\/api\/projects\/parent-suggestions$/, () => {
      return json(ParentSuggestionsResponseSchema.parse({
        version: 1,
        suggestions: deps.parentSuggestions?.listPending() ?? [],
      }));
    }],
    ["POST", /^\/api\/projects\/parent-suggestions$/, async (request) => {
      if (!deps.parentSuggestions) throw new HttpError(404, "NOT_FOUND", "Not found");
      const { projectId, action, suggestedParentId } = ParentSuggestionActionRequestSchema.parse(await readJson(request));
      const result = deps.parentSuggestions.resolve(projectId, action, suggestedParentId);
      if (!result.ok) {
        const status = result.code === "cycle" || result.code === "conflict" ? 409 : 404;
        return json({ error: result.code, reason: result.reason }, status);
      }
      if (action === "accept") events.workChanged(["todos", "wishes"]);
      return json(ParentSuggestionActionResponseSchema.parse(result));
    }],
    ["GET", /^\/api\/activity\/history$/, (request) => {
      const params = new URL(request.url).searchParams;
      const root = params.get("root");
      const kind = params.get("kind");
      const id = params.get("id");
      if (!root?.trim() || !id || (kind !== "wish" && kind !== "todo")) {
        throw new HttpError(400, "VALIDATION_ERROR", "Invalid activity target");
      }
      return json(withCanonicalMemo(() => activityApi.itemHistory(root, kind, id, params.get("includeSubprojects") !== "false")));
    }],
    ["GET", /^\/api\/activity$/, (request) => {
      const params = new URL(request.url).searchParams;
      const splitComma = (values: readonly string[]) =>
        values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
      const projectIds = splitComma([...params.getAll("projectId"), ...params.getAll("projectIds")]);
      const projectRoots = [
        ...params.getAll("projectRoot").map((v) => v.trim()).filter(Boolean),
        ...splitComma(params.getAll("projectRoots")),
      ];
      const rawIncludeSub = params.get("includeSubprojects");
      const includeSubprojects = rawIncludeSub === null ? true : rawIncludeSub !== "false" && rawIncludeSub !== "0";
      const rawLimit = params.get("limit");
      let limit: number | undefined;
      if (rawLimit !== null && rawLimit.trim() !== "") {
        const parsedLimit = Number(rawLimit);
        if (!Number.isInteger(parsedLimit)) {
          throw new HttpError(400, "VALIDATION_ERROR", "Invalid activity limit");
        }
        limit = parsedLimit;
      }
      const cursor = params.get("cursor") || undefined;
      const before = params.get("before") || undefined;
      try {
        return json(
          ActivityResponseSchema.parse(
            withCanonicalMemo(() => activityApi.listActivity({
              ...(projectIds.length > 0 ? { projectIds } : {}),
              ...(projectRoots.length > 0 ? { projectRoots } : {}),
              includeSubprojects,
              limit,
              cursor,
              before,
            })),
          ),
        );
      } catch (error) {
        if (error instanceof ActivityCursorError) {
          throw new HttpError(400, "VALIDATION_ERROR", error.message);
        }
        throw error;
      }
    }],
    ["POST", /^\/api\/activity\/undo$/, async (request) => {
      const body = ActivityUndoRequestSchema.parse(await readJson(request));
      const result = ActivityUndoResponseSchema.parse(await activityApi.undoActivity(body));
      const status = !result.ok && result.error === "not_found" ? 404 : 200;
      return json(result, status);
    }],
    ["GET", /^\/api\/automations\/settings$/, () => json(AutomationSettingsSchema.parse(automationSettings()))],
    ["PUT", /^\/api\/automations\/settings$/, async (request) => {
      const patch = AutomationSettingsPatchSchema.parse(await readJson(request));
      const { chatWishes, meetingSync } = patch;
      if (chatWishes !== undefined || meetingSync !== undefined) {
        await updateSettings(() => settings.patchConfig((raw) => {
          const next = { ...raw };
          if (chatWishes !== undefined) {
            const automations = objectAt(raw, "automations");
            next.automations = { ...automations, chat_wishes: { ...objectAt(automations, "chat_wishes"), enabled: chatWishes } };
          }
          if (meetingSync !== undefined) next.openwhispr = { ...objectAt(raw, "openwhispr"), enabled: meetingSync };
          return next;
        }));
      }
      return json(AutomationSettingsSchema.parse(automationSettings()));
    }],
    ["GET", /^\/api\/usage\/settings$/, () => json(UsageSettingsSchema.parse(usageSettings()))],
    ["PUT", /^\/api\/usage\/settings$/, async (request) => {
      const patch = UsageSettingsPatchSchema.parse(await readJson(request));
      await updateSettings(() => settings.patchConfig((raw) => {
        const insights = typeof raw.insights === "object" && raw.insights !== null ? raw.insights : {};
        return { ...raw, insights: { ...insights,
          ...(patch.subscriptionUsage === undefined ? {} : { subscription_usage: patch.subscriptionUsage }),
          ...(patch.agentUsageHistory === undefined ? {} : { agent_usage_history: patch.agentUsageHistory }) } };
      }));
      const next = usageSettings();
      if (!next.subscriptionUsage) deps.usageLimits?.clear();
      if (!next.agentUsageHistory) deps.usageHistory?.wipe();
      return json(UsageSettingsSchema.parse(next));
    }],
    ["GET", /^\/api\/usage\/limits$/, async () => {
      if (!usageSettings().subscriptionUsage) throw new HttpError(403, "FORBIDDEN", "Subscription usage is turned off");
      const limits = await deps.usageLimits?.read();
      if (!limits) throw new HttpError(403, "FORBIDDEN", "Subscription usage is turned off");
      return json(UsageLimitsResponseSchema.parse(limits));
    }],
    ["GET", /^\/api\/usage\/history$/, async (request) => {
      if (!usageSettings().agentUsageHistory) throw new HttpError(403, "FORBIDDEN", "Agent usage history is turned off");
      const range = UsageHistoryQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
      const history = await deps.usageHistory?.read(range);
      if (!history) throw new HttpError(403, "FORBIDDEN", "Agent usage history is turned off");
      return json(UsageHistoryResponseSchema.parse(history));
    }],
    ["GET", /^\/api\/usage\/activity$/, (request) => {
      const { beforeAt, beforeId, limit } = UsageActivityQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
      const at = beforeAt ?? Number.MAX_SAFE_INTEGER;
      const runs = db.query<ProviderRunRow, [number, number, number, number, number]>(`SELECT id, occurred_at, task, provider, model, duration_ms,
        input_tokens, output_tokens, status, error_kind FROM provider_runs WHERE (occurred_at < ? OR (occurred_at = ? AND id < ?))
        AND occurred_at >= ? ORDER BY occurred_at DESC, id DESC LIMIT ?`)
        .all(at, at, beforeId ?? Number.MAX_SAFE_INTEGER, Date.now() - PROVIDER_RUNS_RETENTION_MS, limit).map((row) => ({ id: row.id, occurredAt: row.occurred_at, task: row.task,
          provider: row.provider, model: row.model, durationMs: row.duration_ms, inputTokens: row.input_tokens,
          outputTokens: row.output_tokens, status: row.status, errorKind: row.error_kind }));
      const last = runs.length === limit ? runs[runs.length - 1] : undefined;
      const nextBefore = last ? { occurredAt: last.occurredAt, id: last.id } : null;
      return json(UsageActivityResponseSchema.parse({ runs, nextBefore }));
    }],
    ["GET", /^\/api\/usage\/features$/, async (request) => {
      const { byHour, ...range } = UsageFeaturesQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
      return json(UsageFeaturesResponseSchema.parse(await deps.featureUsage?.read({ ...range, byHour: byHour === "1" }) ?? { rows: [] }));
    }],
    ["GET", /^\/api\/usage\/rates$/, async (request) => {
      const { model } = UsageRatesQuerySchema.parse({ model: new URL(request.url).searchParams.getAll("model") });
      return json(UsageRatesResponseSchema.parse({ rates: await deps.featureUsage?.rates(model) ?? {} }));
    }],
    ["GET", /^\/api\/events$/, (request, _params, server) => {
      server.timeout(request, 0);
      return new Response(events.stream(request.signal), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
      });
    }],
  ];

  async function route(request: Request, pathname: string, server: ServerLike): Promise<Response> {
    for (const [method, pattern, handler] of table) {
      const match = pattern.exec(pathname);
      if (match && request.method === method) return handler(request, match.slice(1), server);
    }
    throw new HttpError(404, "NOT_FOUND", "Not found");
  }

  return async function fetch(request: Request, server: ServerLike): Promise<Response> {
    const started = performance.now();
    const { pathname } = new URL(request.url);
    let response: Response;
    try {
      if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
        throw new HttpError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${MAX_BODY_BYTES} bytes`);
      }
      response = await route(request, pathname, server);
    } catch (error) {
      if (error instanceof HttpError) response = errorResponse(error.status, error.code, error.message);
      else if (error instanceof z.ZodError) response = errorResponse(400, "VALIDATION_ERROR", "Invalid request", error.issues);
      else if (error instanceof RegistryConflictError) response = errorResponse(409, "CONFLICT", error.message);
      else response = errorResponse(500, "INTERNAL_ERROR", "Internal error");
    }
    deps.log?.({ path: pathname, status: response.status, ms: Math.round(performance.now() - started) });
    return response;
  };
}

export type ApiHandler = ReturnType<typeof createApi>;

// Binds under umask 0177 so pa.sock is 0600 from creation; body limits are enforced in the handler.
export function serveApi(socketPath: string, handler: ApiHandler) {
  const previous = process.umask(0o177);
  try {
    // @types/bun types idleTimeout as undefined on UnixServeOptions, but Bun honors idleTimeout: 0
    // at runtime (otherwise its 10s default kills idle /api/events SSE streams despite server.timeout(req, 0)).
    return Bun.serve({ unix: socketPath, fetch: handler, idleTimeout: 0 } as unknown as Bun.Serve.Options<undefined, never>);
  } finally {
    process.umask(previous);
  }
}
