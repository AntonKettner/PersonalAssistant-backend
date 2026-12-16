import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiErrorSchema,
  HistoryResponseSchema,
  InboxResponseSchema,
  MeetingDetailResponseSchema,
  MeetingReassignResponseSchema,
  type SseEvent,
} from "@pa/shared";
import { stringify } from "yaml";
import { createEventHub } from "../src/api/events";
import { createApi, serveApi } from "../src/api/server";
import { listOwnedItemsForSource } from "../src/core/activityIndex";
import { PA_DIR } from "../src/core/fileMap";
import { type ExtractedMeetingItem, type MeetingExtraction } from "../src/core/extractMeetings";
import { createProjectLocks } from "../src/core/projectLock";
import { type Complete, createProviderRunner, ProviderError } from "../src/core/providers";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { applyTriage } from "../src/core/triage";
import { createOpenWhisprReader } from "../src/ingest/openwhispr/db";
import { createOpenWhisprWatcher, type RecordingHeartbeat } from "../src/ingest/openwhispr/watcher";
import { createTodoSessions } from "../src/todos/todosEdit";
import { createVoiceDispatcher } from "../src/voice/dispatch";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mItem(partial: Partial<ExtractedMeetingItem> & { kind: ExtractedMeetingItem["kind"] }): ExtractedMeetingItem {
  return {
    id: null,
    ref: null,
    file: null,
    heading: null,
    text: null,
    status: null,
    requester: null,
    owner: null,
    due: null,
    date: null,
    event: null,
    responsibility: null,
    timing: null,
    waiting_for_user: null,
    category: null,
    wish_ids: null,
    coverage: null,
    quote: "synthetic quote",
    ...partial,
  };
}

function makeHarness() {
  const root = tempDir("pa-mtg11-");
  const stateDir = join(root, "state");
  const configDir = join(root, "config");
  const alphaRoot = join(root, "alpha");
  const betaRoot = join(root, "beta");
  const t3DbPath = join(root, "t3.db");
  for (const dir of [stateDir, configDir, alphaRoot, betaRoot, join(stateDir, "inbox")]) {
    mkdirSync(dir, { recursive: true });
  }
  const sourceDbPath = join(root, "openwhispr.db");
  const sourceDb = new Database(sourceDbPath);
  cleanups.push(() => sourceDb.close());
  sourceDb.exec(`
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT, space_id INTEGER, account_id TEXT, deleted_at TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, content TEXT, enhanced_content TEXT, transcript TEXT,
      note_type TEXT, folder_id INTEGER, space_id INTEGER, account_id TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE speaker_mappings (note_id INTEGER, speaker_id TEXT, display_name TEXT);
    CREATE TABLE meeting_sessions (id INTEGER PRIMARY KEY, note_id INTEGER, state TEXT, published_rev INTEGER);
    INSERT INTO folders VALUES (1, 'Meetings', 10, 'a', NULL), (2, 'Alpha', 10, 'a', NULL);
  `);

  writeFileSync(
    join(configDir, "config.yaml"),
    stringify({
      version: 1,
      roots: { privat: root },
      threads: { t3_state_db: t3DbPath },
      openwhispr: { enabled: true, db_path: sourceDbPath, account_id: "a", space_id: 10, quiet_window_sec: 10, min_words: 2 },
    }),
  );
  writeFileSync(
    join(configDir, "routes.yaml"),
    stringify({
      version: 1,
      routes: [
        { id: "alpha", name: "Alpha Project", root_path: alphaRoot, openwhispr_folders: ["Alpha"] },
        { id: "beta", name: "Beta Project", root_path: betaRoot },
      ],
    }),
  );

  const seen: SseEvent[] = [];
  const hub = createEventHub();
  const notify = (event: SseEvent) => {
    seen.push(event);
    hub.notify(event);
  };
  const events = { ...hub, notify };
  const settings = loadSettings({ configDir, stateDir, homeDir: root }, () => {}, notify);
  const db = openState(stateDir);
  let time = 1_765_000_000_000;
  const now = () => time;
  let beat: RecordingHeartbeat | null = null;
  let wishEditingRoot: string | null = null;
  let synthesisCalls = 0;

  let handler: (task: string, prompt: string) => unknown | Promise<unknown> = (task) => {
    if (task === "classification") {
      return {
        project_id: "alpha",
        confidence: 0.9,
        slug: "sync",
        participants: ["Alex"],
        one_line_summary: "Alpha sync",
        candidate_project_ids: ["alpha", "beta"],
        suggested_new_folder_slug: "sync",
        reason: "Matches alpha",
      };
    }
    return {
      summary_md: "## Summary\nMeeting summary.",
      items: [
        mItem({ kind: "todo.add", text: "Ship the feature", quote: "ship the feature" }),
        mItem({ kind: "wish.add", text: "Export button", requester: "Alex", status: "open", quote: "export button" }),
        mItem({ kind: "progress.add", date: "2026-12-01", event: "Aligned on scope", quote: "aligned on scope" }),
      ],
    } satisfies MeetingExtraction;
  };

  const complete: Complete = async (task, prompt, schema) => {
    if (task === "synthesis") synthesisCalls++;
    const raw = await handler(task, prompt);
    return { data: schema.parse(raw), providerId: "anthropic", model: "fixture" };
  };

  const baseProviders = createProviderRunner({ db, config: () => settings.get().config, now });
  const providers = { ...baseProviders, complete };
  const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => settings.get().routes.routes });
  const todoSessions = createTodoSessions();
  const watcher = createOpenWhisprWatcher({
    db,
    settings,
    read,
    providers,
    stateDir,
    homeDir: root,
    now,
    notify,
    micInUse: async () => [],
    heartbeat: () => beat,
    hasOpenTodoSession: () => todoSessions.hasActive(),
    hasOpenWishSession: (projectRoot) => wishEditingRoot === projectRoot,
  });

  const secrets = createSecretsStore({ PA_TEST_MODE: "1" });
  const socket = join(stateDir, "pa.sock");
  const dispatcher = createVoiceDispatcher({
    socketPath: socket,
    settings: settings.get,
    secrets: secrets.get,
    paBin: () => "/opt/pa/bin/pa",
    resolveCli: () => null,
    notify,
    homeDir: root,
    osascript: async () => true,
  });
  const server = serveApi(
    socket,
    createApi({
      db,
      settings,
      watcher,
      dispatcher,
      secrets,
      events,
      homeDir: root,
      resolveCli: () => null,
      paBin: () => "/opt/pa/bin/pa",
      todoSessions,
    }),
  );
  cleanups.push(async () => {
    events.close();
    await server.stop(true);
    db.close();
  });

  const addNote = (
    id: number,
    opts: { title?: string; transcript?: string; folder?: number; sessionStatus?: string; publishedRev?: number } = {},
  ) => {
    sourceDb.run(
      `INSERT INTO notes VALUES (?, ?, '', '', ?, 'meeting', ?, 10, 'a', '2026-12-01 10:00:00', '2026-12-01 10:00:00', NULL)`,
      [
        id,
        opts.title ?? "Weekly Sync",
        opts.transcript ?? "We will ship the feature, want an export button, and aligned on scope.",
        opts.folder ?? 1,
      ],
    );
    if (opts.sessionStatus !== undefined) {
      sourceDb.run(`INSERT INTO meeting_sessions VALUES (?, ?, ?, ?)`, [id, id, opts.sessionStatus, opts.publishedRev ?? 1]);
    }
  };

  const addDiscoveredProject = (id: string, subpath: string) => {
    const dir = join(root, subpath);
    mkdirSync(dir, { recursive: true });
    using t3 = new Database(t3DbPath);
    t3.exec("CREATE TABLE IF NOT EXISTS projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)");
    t3.run("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)", [id, dir]);
    return dir;
  };

  const call = (path: string, init: RequestInit = {}) => fetch(`http://localhost${path}`, { ...init, unix: socket });
  const send = (method: string, path: string, body: unknown) =>
    call(path, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  return {
    root,
    t3DbPath,
    alphaRoot,
    betaRoot,
    db,
    sourceDb,
    settings,
    watcher,
    seen,
    addNote,
    addDiscoveredProject,
    call,
    send,
    setHandler: (next: typeof handler) => {
      handler = next;
    },
    setHeartbeat: (next: RecordingHeartbeat | null) => {
      beat = next;
    },
    setWishEditingRoot: (next: string | null) => {
      wishEditingRoot = next;
    },
    advance: (delta: number) => {
      time += delta;
    },
    synthesisCalls: () => synthesisCalls,
    resetSynthesisCalls: () => {
      synthesisCalls = 0;
    },
  };
}

describe("MTG-11: route_source provenance and POST /api/meetings/:id/reassign", () => {
  test("tracks routeSource='ai' on auto-route, flips to 'user' on triage keep/attach/merge, and preserves 'user' on resync/reextract", async () => {
    const h = makeHarness();

    // 1. Auto-route to existing project sets routeSource='ai' in GET /api/history and GET /api/meetings/:id.
    h.addNote(1, { title: "Alpha Weekly" });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    const detail1 = MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/1")).json());
    expect(detail1.meeting.routedProjectId).toBe("alpha");
    expect(detail1.meeting.routeSource).toBe("ai");

    const history1 = HistoryResponseSchema.parse(await (await h.call("/api/history?type=meeting")).json());
    expect(history1.meetings.find((m) => m.noteId === 1)?.routeSource).toBe("ai");

    // 2. Auto-file to new project starts as 'ai', then Inbox 'Keep' (dismiss on review_new_project) sets 'user'.
    h.addNote(2, { title: "New Topic" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: null,
          confidence: 0.05,
          slug: "new-topic",
          participants: ["Alex"],
          one_line_summary: "New topic",
          candidate_project_ids: ["alpha"],
          suggested_new_folder_slug: "new-topic",
          reason: "No matching project",
        };
      }
      return {
        summary_md: "## Summary\nNew topic summary.",
        items: [mItem({ kind: "todo.add", text: "Draft brief", quote: "ship the feature" })],
      } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: false })).processed).toEqual([2]);
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/2")).json()).meeting.routeSource).toBe("ai");

    const keepTriage = h.db.query<{ id: string }, [number]>("SELECT id FROM triage_items WHERE note_id = ? AND status = 'pending'").get(2)!;
    expect(keepTriage).not.toBeNull();
    await applyTriage({ watcher: h.watcher, settings: h.settings, id: keepTriage.id, input: { action: "dismiss" }, homeDir: h.root });
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/2")).json()).meeting.routeSource).toBe("user");

    // 3. Re-syncing and re-extracting a 'user'-confirmed meeting preserves routeSource='user'.
    expect((await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: true })).processed).toEqual([2]);
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/2")).json()).meeting.routeSource).toBe("user");
    expect((await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: false, reextract: true })).processed).toEqual([2]);
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/2")).json()).meeting.routeSource).toBe("user");

    // 4. Triage 'attach' (choose_project) sets routeSource='user'.
    h.addNote(3, { title: "Ambiguous Sync" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.3,
          slug: "ambiguous",
          participants: [],
          one_line_summary: "Ambiguous",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "ambiguous",
          reason: "Unclear",
        };
      }
      return { summary_md: "## Summary\nAttached.", items: [] } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 3, forceResync: false })).triage).toEqual([3]);
    const attachTriage = h.db.query<{ id: string }, [number]>("SELECT id FROM triage_items WHERE note_id = ? AND status = 'pending'").get(3)!;
    await applyTriage({
      watcher: h.watcher,
      settings: h.settings,
      id: attachTriage.id,
      input: { action: "attach", project_id: "beta" },
      homeDir: h.root,
    });
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/3")).json()).meeting).toMatchObject({
      routedProjectId: "beta",
      routeSource: "user",
    });

    // 5. Triage 'merge' (review_new_project -> existing project) sets routeSource='user'.
    h.addNote(4, { title: "Merge Candidate" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: null,
          confidence: 0.04,
          slug: "merge-cand",
          participants: [],
          one_line_summary: "Merge candidate",
          candidate_project_ids: ["beta"],
          suggested_new_folder_slug: "merge-cand",
          reason: "Low confidence",
        };
      }
      return { summary_md: "## Summary\nMerged.", items: [] } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 4, forceResync: false })).processed).toEqual([4]);
    const mergeTriage = h.db.query<{ id: string }, [number]>("SELECT id FROM triage_items WHERE note_id = ? AND status = 'pending'").get(4)!;
    await applyTriage({
      watcher: h.watcher,
      settings: h.settings,
      id: mergeTriage.id,
      input: { action: "merge", project_id: "beta" },
      homeDir: h.root,
    });
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/4")).json()).meeting).toMatchObject({
      routedProjectId: "beta",
      routeSource: "user",
    });
  });

  test("reassign action='assign' moves files cleanly to target project, preserves user-edited items, and sets routeSource='user'", async () => {
    const h = makeHarness();
    h.addNote(1, {
      title: "Architecture Review",
      transcript: "We will ship the feature, write docs, want an export button, and aligned on scope.",
    });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.9,
          slug: "arch",
          participants: ["Alex"],
          one_line_summary: "Arch review",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "arch",
          reason: "Matches alpha",
        };
      }
      return {
        summary_md: "## Summary\nArch review summary.",
        items: [
          mItem({ kind: "todo.add", text: "Ship the feature", quote: "ship the feature" }),
          mItem({ kind: "todo.add", text: "Write docs", quote: "write docs" }),
          mItem({ kind: "wish.add", text: "Export button", requester: "Alex", status: "open", quote: "export button" }),
          mItem({ kind: "progress.add", date: "2026-12-01", event: "Aligned on scope", quote: "aligned on scope" }),
        ],
      } satisfies MeetingExtraction;
    });

    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);
    const alphaRaw = join(h.alphaRoot, ".meetings", "raw", "openwhispr-1.md");
    const alphaNote = join(h.alphaRoot, ".meetings", "openwhispr-1.md");
    const alphaTodos = join(h.alphaRoot, ".todos", "README.md");
    const alphaTimeline = join(h.alphaRoot, ".meetings", "timeline.md");
    const alphaWishes = join(h.alphaRoot, PA_DIR, "wishes.md");
    expect(existsSync(alphaRaw)).toBe(true);
    expect(existsSync(alphaNote)).toBe(true);
    expect(readFileSync(alphaTodos, "utf8")).toContain("Ship the feature");
    expect(readFileSync(alphaTodos, "utf8")).toContain("Write docs");
    expect(readFileSync(alphaWishes, "utf8")).toContain("Export button");
    expect(readFileSync(alphaTimeline, "utf8")).toContain("Aligned on scope");

    // Simulate user editing one todo in Alpha so cleanup must preserve it while removing the unedited one.
    writeFileSync(alphaTodos, readFileSync(alphaTodos, "utf8").replace("Write docs", "Write detailed API docs"));

    h.seen.length = 0;
    const response = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(response.status).toBe(200);
    const body = MeetingReassignResponseSchema.parse(await response.json());
    expect(body.ok).toBe(true);
    expect(body.meeting).toMatchObject({
      noteId: 1,
      status: "done",
      routedProjectId: "beta",
      projectName: "Beta Project",
      routeSource: "user",
    });

    // Old project meeting files & unedited items removed; user-edited todo and Alpha project directory preserved.
    expect(existsSync(h.alphaRoot)).toBe(true);
    expect(existsSync(alphaRaw)).toBe(false);
    expect(existsSync(alphaNote)).toBe(false);
    expect(readFileSync(alphaTodos, "utf8")).not.toContain("Ship the feature");
    expect(readFileSync(alphaTodos, "utf8")).toContain("Write detailed API docs");
    expect(readFileSync(alphaWishes, "utf8")).not.toContain("Export button");
    expect(readFileSync(alphaTimeline, "utf8")).not.toContain("<!-- pa:note:1 -->");
    expect(listOwnedItemsForSource(h.db, "alpha", "meeting", "1", "wish")).toHaveLength(0);

    // New project has the filed meeting outputs and owned items.
    expect(existsSync(join(h.betaRoot, ".meetings", "raw", "openwhispr-1.md"))).toBe(true);
    expect(existsSync(join(h.betaRoot, ".meetings", "openwhispr-1.md"))).toBe(true);
    expect(readFileSync(join(h.betaRoot, ".todos", "README.md"), "utf8")).toContain("Ship the feature");
    expect(readFileSync(join(h.betaRoot, PA_DIR, "wishes.md"), "utf8")).toContain("Export button");
    expect(readFileSync(join(h.betaRoot, ".meetings", "timeline.md"), "utf8")).toContain("Aligned on scope");
    expect(h.seen.some((e) => e.type === "meeting.updated" && e.noteId === 1 && e.sorting === true)).toBe(true);
    expect(h.seen.some((e) => e.type === "meeting.updated" && e.noteId === 1 && e.sorting === false)).toBe(true);

    // Also supports reassigning to a discovered T3 project (not in routes.yaml).
    const discoveredDir = h.addDiscoveredProject("gamma-t3", "gamma-disc");
    const moveDisc = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "gamma-disc" });
    expect(moveDisc.status).toBe(200);
    const discBody = MeetingReassignResponseSchema.parse(await moveDisc.json());
    expect(discBody.meeting).toMatchObject({
      routedProjectId: "gamma-disc",
      projectRoot: discoveredDir,
      routeSource: "user",
    });
    expect(existsSync(join(h.betaRoot, ".meetings", "openwhispr-1.md"))).toBe(false);
    expect(existsSync(join(discoveredDir, PA_DIR, "meetings", "openwhispr-1.md"))).toBe(true);
  });

  test("reassign supports create_project, confirm, and same-project assign without re-synthesizing", async () => {
    const h = makeHarness();
    h.addNote(1, { title: "Kickoff" });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/1")).json()).meeting.routeSource).toBe("ai");

    // 1. action='confirm' marks routeSource='user' without invoking synthesis.
    h.resetSynthesisCalls();
    h.seen.length = 0;
    const confirmRes = await h.send("POST", "/api/meetings/1/reassign", { action: "confirm" });
    expect(confirmRes.status).toBe(200);
    const confirmBody = MeetingReassignResponseSchema.parse(await confirmRes.json());
    expect(confirmBody.meeting).toMatchObject({ routedProjectId: "alpha", routeSource: "user" });
    expect(h.synthesisCalls()).toBe(0);
    expect(h.seen.some((e) => e.type === "meeting.updated" && e.noteId === 1)).toBe(true);

    // 2. action='assign' to the same project also avoids synthesis and resolves pending review_new_project triage.
    h.addNote(2, { title: "Brand New" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: null,
          confidence: 0.05,
          slug: "brand-new",
          participants: [],
          one_line_summary: "Brand new",
          candidate_project_ids: ["alpha"],
          suggested_new_folder_slug: "brand-new",
          reason: "New topic",
        };
      }
      return { summary_md: "## Summary\nBrand new.", items: [] } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: false })).processed).toEqual([2]);
    h.resetSynthesisCalls();
    const sameRes = await h.send("POST", "/api/meetings/2/reassign", { action: "assign", projectId: "brand-new" });
    expect(sameRes.status).toBe(200);
    expect(MeetingReassignResponseSchema.parse(await sameRes.json()).meeting).toMatchObject({
      routedProjectId: "brand-new",
      routeSource: "user",
    });
    expect(h.synthesisCalls()).toBe(0);
    expect(h.db.query("SELECT id FROM triage_items WHERE note_id = 2 AND status = 'pending'").get()).toBeNull();

    // 3. action='create_project' scaffolds a new project, moves meeting files, and sets routeSource='user'.
    const createRes = await h.send("POST", "/api/meetings/1/reassign", {
      action: "create_project",
      slug: "delta-ops",
      name: "Delta Ops",
    });
    expect(createRes.status).toBe(200);
    const createBody = MeetingReassignResponseSchema.parse(await createRes.json());
    expect(createBody.meeting).toMatchObject({
      noteId: 1,
      routedProjectId: "delta-ops",
      projectName: "Delta Ops",
      routeSource: "user",
    });
    expect(existsSync(join(h.root, "delta-ops", PA_DIR, "meetings", "openwhispr-1.md"))).toBe(true);
    expect(existsSync(join(h.alphaRoot, ".meetings", "openwhispr-1.md"))).toBe(false);

    // Duplicate slug is rejected with 409.
    const dupRes = await h.send("POST", "/api/meetings/1/reassign", { action: "create_project", slug: "alpha" });
    expect(dupRes.status).toBe(409);
    expect(ApiErrorSchema.parse(await dupRes.json()).error.code).toBe("CONFLICT");

    // Failed synthesis during create_project rolls back the newly scaffolded project.
    h.setHandler(() => {
      throw new ProviderError("unavailable");
    });
    const failCreate = await h.send("POST", "/api/meetings/1/reassign", { action: "create_project", slug: "rollback-proj" });
    expect(failCreate.status).toBe(503);
    expect(existsSync(join(h.root, "rollback-proj"))).toBe(false);
    expect(h.settings.get().routes.routes.map((r) => r.id)).not.toContain("rollback-proj");
  });

  test("reassign enforces 404, 400, and 409 guards (unknown, active/recording, in-flight, open editor, invalid project)", async () => {
    const h = makeHarness();

    // 404 for unknown meeting ID.
    const missing = await h.send("POST", "/api/meetings/99999/reassign", { action: "assign", projectId: "beta" });
    expect(missing.status).toBe(404);
    expect(ApiErrorSchema.parse(await missing.json()).error.code).toBe("NOT_FOUND");

    // 400 for invalid slug.
    const badSlug = await h.send("POST", "/api/meetings/1/reassign", { action: "create_project", slug: "../evil" });
    expect(badSlug.status).toBe(400);
    expect(ApiErrorSchema.parse(await badSlug.json()).error.code).toBe("VALIDATION_ERROR");

    // File meeting #1 into alpha.
    h.addNote(1, { title: "Guarded Sync", sessionStatus: "finalized" });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    // 409 for invalid/unknown projectId.
    const badProj = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "does-not-exist" });
    expect(badProj.status).toBe(409);
    expect(ApiErrorSchema.parse(await badProj.json()).error.code).toBe("CONFLICT");

    // 409 while meeting is active in note_sync_state.
    h.db.run("UPDATE note_sync_state SET status = 'active' WHERE note_id = 1");
    const activeRes = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(activeRes.status).toBe(409);
    expect(ApiErrorSchema.parse(await activeRes.json()).error.code).toBe("CONFLICT");
    h.db.run("UPDATE note_sync_state SET status = 'done' WHERE note_id = 1");

    // 409 while OpenWhispr session is unfinalized (still recording).
    h.sourceDb.run("UPDATE meeting_sessions SET state = 'recording' WHERE note_id = 1");
    const recRes = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(recRes.status).toBe(409);
    expect(ApiErrorSchema.parse(await recRes.json()).error.message.toLowerCase()).toContain("recording");
    h.sourceDb.run("UPDATE meeting_sessions SET state = 'finalized' WHERE note_id = 1");

    // 409 while heartbeat indicates this meeting is recording.
    h.setHeartbeat({
      meeting: { noteId: 1, sessionId: 1, state: "recording" },
      bundleId: "com.personalassistant.openwhispr",
      updatedAt: 1_765_000_000_000,
    });
    const beatRes = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(beatRes.status).toBe(409);
    expect(ApiErrorSchema.parse(await beatRes.json()).error.message.toLowerCase()).toContain("recording");
    h.setHeartbeat(null);

    // 409 while a To-dos edit session is open.
    expect((await h.send("POST", "/api/todos/edit/begin", { session: "edit-sess-1" })).status).toBe(200);
    const todoBusy = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(todoBusy.status).toBe(409);
    expect(ApiErrorSchema.parse(await todoBusy.json()).error.message).toContain("To-dos");
    expect((await h.send("POST", "/api/todos/edit/end", { session: "edit-sess-1" })).status).toBe(200);

    // 409 while a Wishes edit session is open on source or target project.
    h.setWishEditingRoot(h.alphaRoot);
    const wishBusy = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(wishBusy.status).toBe(409);
    expect(ApiErrorSchema.parse(await wishBusy.json()).error.message).toContain("Wishes");
    h.setWishEditingRoot(null);

    // 409 while meeting is currently in-flight / synthesizing.
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.setHandler(async () => {
      started.resolve();
      await release.promise;
      return { summary_md: "## Summary\nDone.", items: [] } satisfies MeetingExtraction;
    });
    const inFlight = h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false, reextract: true });
    await started.promise;
    const busyRes = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(busyRes.status).toBe(409);
    expect(ApiErrorSchema.parse(await busyRes.json()).error.message.toLowerCase()).toContain("synthesized");
    release.resolve();
    await inFlight;
  });

  test("withProjects acquires multiple project locks in deterministic order without deadlocking", async () => {
    const locks = createProjectLocks();
    const events: string[] = [];
    const first = locks.withProjects(["beta", "alpha"], async () => {
      events.push("first:start");
      await Bun.sleep(20);
      events.push("first:end");
    });
    const second = locks.withProjects(["alpha", "beta"], async () => {
      events.push("second:start");
      events.push("second:end");
    });
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });

  test("assigning a failed or needs_triage meeting to its provisionally recorded project succeeds, emits inbox.updated, and inbox exposes failedMeetings routeSource", async () => {
    const h = makeHarness();

    // 1. Force a failed meeting whose provisional routed_project_id is 'alpha' (max_attempts = 1).
    const currentConfig = h.settings.get().config;
    await h.settings.updateConfig({
      ...currentConfig,
      openwhispr: { ...currentConfig.openwhispr, max_attempts: 1 },
    });
    h.addNote(10, { title: "Failed Provisional" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.9,
          slug: "failed-prov",
          participants: ["Alex"],
          one_line_summary: "Failed provisional",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "failed-prov",
          reason: "Matches alpha",
        };
      }
      throw new ProviderError("unavailable");
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 10, forceResync: false })).skipped).toEqual([10]);

    // GET /api/inbox exposes failedMeetings with routeSource='ai'.
    const inboxBefore = InboxResponseSchema.parse(await (await h.call("/api/inbox")).json());
    expect(inboxBefore.failedMeetings).toHaveLength(1);
    expect(inboxBefore.failedMeetings[0]).toMatchObject({
      noteId: 10,
      status: "failed",
      routedProjectId: "alpha",
      routeSource: "ai",
    });

    // Restore synthesis handler and assign failed meeting #10 to its provisional project 'alpha'.
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.9,
          slug: "failed-prov",
          participants: ["Alex"],
          one_line_summary: "Failed provisional",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "failed-prov",
          reason: "Matches alpha",
        };
      }
      return {
        summary_md: "## Summary\nRecovered cleanly.",
        items: [mItem({ kind: "todo.add", text: "Follow up after recovery", quote: "ship the feature" })],
      } satisfies MeetingExtraction;
    });

    h.seen.length = 0;
    const retryRes = await h.send("POST", "/api/meetings/10/reassign", { action: "assign", projectId: "alpha" });
    expect(retryRes.status).toBe(200);
    const retryBody = MeetingReassignResponseSchema.parse(await retryRes.json());
    expect(retryBody.meeting).toMatchObject({
      noteId: 10,
      status: "done",
      routedProjectId: "alpha",
      routeSource: "user",
    });
    expect(existsSync(join(h.alphaRoot, ".meetings", "openwhispr-10.md"))).toBe(true);
    expect(readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8")).toContain("Follow up after recovery");
    expect(h.seen.some((e) => e.type === "inbox.updated")).toBe(true);

    // 2. needs_triage meeting with provisionally recorded routed_project_id='alpha' assigns to 'alpha' without 409 overlap or self-cleanup.
    h.addNote(11, { title: "Needs Triage Provisional" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.3,
          slug: "triage-prov",
          participants: [],
          one_line_summary: "Ambiguous",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "triage-prov",
          reason: "Needs triage",
        };
      }
      return {
        summary_md: "## Summary\nTriage resolved to alpha.",
        items: [mItem({ kind: "todo.add", text: "Confirm alpha delivery", quote: "ship the feature" })],
      } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 11, forceResync: false })).triage).toEqual([11]);
    h.db.run("UPDATE note_sync_state SET routed_project_id = 'alpha', routed_root = ? WHERE note_id = 11", [h.alphaRoot]);

    h.seen.length = 0;
    const triageRes = await h.send("POST", "/api/meetings/11/reassign", { action: "assign", projectId: "alpha" });
    expect(triageRes.status).toBe(200);
    const triageBody = MeetingReassignResponseSchema.parse(await triageRes.json());
    expect(triageBody.meeting).toMatchObject({
      noteId: 11,
      status: "done",
      routedProjectId: "alpha",
      routeSource: "user",
    });
    expect(existsSync(join(h.alphaRoot, ".meetings", "openwhispr-11.md"))).toBe(true);
    expect(readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8")).toContain("Confirm alpha delivery");
    expect(h.db.query("SELECT id FROM triage_items WHERE note_id = 11 AND status = 'pending'").get()).toBeNull();
    expect(h.seen.some((e) => e.type === "inbox.updated")).toBe(true);
  });

  test("A -> B -> C preserves A's pending cleanup while A -> B -> A cancels stale A cleanup without corrupting A, and drain() tracks in-flight reassigns", async () => {
    const h = makeHarness();
    const gammaDir = h.addDiscoveredProject("gamma-t3", "gamma-disc");

    // File meeting #1 into alpha with todo + wish + timeline.
    h.addNote(1, { title: "Move Chain" });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);
    const alphaWishes = join(h.alphaRoot, PA_DIR, "wishes.md");
    expect(readFileSync(alphaWishes, "utf8")).toContain("Export button");

    // Move A -> B while wish editor opens on alpha during synthesis so alpha cleanup is deferred.
    const defaultExtract = (): MeetingExtraction => ({
      summary_md: "## Summary\nMoved summary.",
      items: [
        mItem({ kind: "todo.add", text: "Ship the feature", quote: "ship the feature" }),
        mItem({ kind: "wish.add", text: "Export button", requester: "Alex", status: "open", quote: "export button" }),
        mItem({ kind: "progress.add", date: "2026-12-01", event: "Aligned on scope", quote: "aligned on scope" }),
      ],
    });
    h.setHandler((task) => {
      if (task === "synthesis") h.setWishEditingRoot(h.alphaRoot);
      return defaultExtract();
    });
    const moveAB = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(moveAB.status).toBe(200);
    expect(h.db.query("SELECT value FROM kv_state WHERE key = 'openwhispr_pending_cleanup:1:alpha'").get()).not.toBeNull();
    expect(readFileSync(alphaWishes, "utf8")).toContain("Export button");

    // Move B -> C while alpha's wish editor is still open; alpha's pending cleanup key must be preserved.
    h.setHandler(() => defaultExtract());
    const moveBC = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "gamma-disc" });
    expect(moveBC.status).toBe(200);
    expect(h.db.query("SELECT value FROM kv_state WHERE key = 'openwhispr_pending_cleanup:1:alpha'").get()).not.toBeNull();
    expect(h.db.query("SELECT value FROM kv_state WHERE key = 'openwhispr_pending_cleanup:1:beta'").get()).toBeNull();
    expect(existsSync(join(h.betaRoot, ".meetings", "openwhispr-1.md"))).toBe(false);
    expect(existsSync(join(gammaDir, PA_DIR, "meetings", "openwhispr-1.md"))).toBe(true);

    // Once alpha's wish editor closes, poll() + drain() runs alpha's preserved pending cleanup cleanly.
    h.setWishEditingRoot(null);
    h.watcher.poll();
    await h.watcher.drain();
    expect(h.db.query("SELECT value FROM kv_state WHERE key = 'openwhispr_pending_cleanup:1:alpha'").get()).toBeNull();
    expect(readFileSync(alphaWishes, "utf8")).not.toContain("Export button");
    expect(existsSync(join(gammaDir, PA_DIR, "meetings", "openwhispr-1.md"))).toBe(true);

    // Now test A -> B -> A: stale pending cleanup for A must be cancelled and never corrupt A.
    h.addNote(2, { title: "Bounce Back" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.9,
          slug: "bounce",
          participants: ["Alex"],
          one_line_summary: "Bounce back",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "bounce",
          reason: "Matches alpha",
        };
      }
      return defaultExtract();
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: false })).processed).toEqual([2]);

    // Move 2: A -> B with wish editor opening mid-synthesis on alpha to retain pending cleanup for alpha.
    h.setHandler((task) => {
      if (task === "synthesis") h.setWishEditingRoot(h.alphaRoot);
      return defaultExtract();
    });
    expect((await h.send("POST", "/api/meetings/2/reassign", { action: "assign", projectId: "beta" })).status).toBe(200);
    const savedAlphaPending = h.db
      .query<{ value: string }, []>("SELECT value FROM kv_state WHERE key = 'openwhispr_pending_cleanup:2:alpha'")
      .get();
    expect(savedAlphaPending).not.toBeNull();

    // Move 2 back: B -> A, while also verifying watcher.drain() waits for in-flight reassignMeeting.
    h.setWishEditingRoot(null);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.setHandler(async () => {
      entered.resolve();
      await release.promise;
      return defaultExtract();
    });
    const moveBA = h.watcher.reassignMeeting(2, { action: "assign", projectId: "alpha" });
    await entered.promise;
    let drained = false;
    const drainPromise = h.watcher.drain().then(() => {
      drained = true;
    });
    await Bun.sleep(15);
    expect(drained).toBe(false);
    // poll() must also skip pending cleanup while noteId 2 is claimed.
    h.watcher.poll();
    release.resolve();
    await moveBA;
    await drainPromise;
    expect(drained).toBe(true);

    // Even if a stale pending cleanup row for alpha exists (or legacy key openwhispr_pending_cleanup:2), poll() cancels it without corrupting alpha.
    h.db.run(
      "INSERT OR REPLACE INTO kv_state (key, value, updated_at) VALUES ('openwhispr_pending_cleanup:2', ?, 1)",
      [savedAlphaPending!.value],
    );
    h.watcher.poll();
    await h.watcher.drain();
    expect(h.db.query("SELECT key FROM kv_state WHERE key LIKE 'openwhispr_pending_cleanup:2%'").all()).toHaveLength(0);
    expect(existsSync(join(h.alphaRoot, ".meetings", "openwhispr-2.md"))).toBe(true);
    expect(readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8")).toContain("Ship the feature");
    expect(readFileSync(alphaWishes, "utf8")).toContain("Export button");
    expect(readFileSync(join(h.alphaRoot, ".meetings", "timeline.md"), "utf8")).toContain("<!-- pa:note:2 -->");
  });

  test("action='confirm' returns 409 on needs_triage, failed, and preexisting meetings", async () => {
    const h = makeHarness();
    h.addNote(1, { title: "Triage Note" });
    h.addNote(2, { title: "Failed Note" });
    h.addNote(3, { title: "Preexisting Note" });
    h.db.run(
      `INSERT INTO note_sync_state (note_id, space_id, account_id, title, note_created_at, status, transcript_sha256, last_seen_change_at, routed_project_id, updated_at)
       VALUES (1, 10, 'a', 'Triage Note', '2026-12-01 10:00:00', 'needs_triage', 'sha1', 1, 'alpha', 1),
              (2, 10, 'a', 'Failed Note', '2026-12-01 10:00:00', 'failed', 'sha2', 1, 'alpha', 1),
              (3, 10, 'a', 'Preexisting Note', '2026-12-01 10:00:00', 'preexisting', 'sha3', 1, NULL, 1)`,
    );

    for (const id of [1, 2, 3]) {
      const res = await h.send("POST", `/api/meetings/${id}/reassign`, { action: "confirm" });
      expect(res.status).toBe(409);
      expect(ApiErrorSchema.parse(await res.json()).error.code).toBe("CONFLICT");
    }
  });

  test("a meeting the user chose not to file stays listed as dismissed and can still be filed by hand", async () => {
    const h = makeHarness();
    h.addNote(3, { title: "Ambiguous Sync" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: "alpha",
          confidence: 0.3,
          slug: "ambiguous",
          participants: [],
          one_line_summary: "Ambiguous",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "ambiguous",
          reason: "Unclear",
        };
      }
      return { summary_md: "## Summary\nFiled later.", items: [] } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 3, forceResync: false })).triage).toEqual([3]);
    const pending = h.db.query<{ id: string }, [number]>("SELECT id FROM triage_items WHERE note_id = ? AND status = 'pending'").get(3)!;
    await applyTriage({ watcher: h.watcher, settings: h.settings, id: pending.id, input: { action: "dismiss" }, homeDir: h.root });

    const detail = async () => MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/3")).json()).meeting;
    expect(await detail()).toMatchObject({ status: "preexisting", dismissed: true, routedProjectId: null });
    const history = HistoryResponseSchema.parse(await (await h.call("/api/history?type=meeting")).json());
    expect(history.meetings.map((m) => [m.noteId, m.dismissed])).toEqual([[3, true]]);

    const res = await h.send("POST", "/api/meetings/3/reassign", { action: "assign", projectId: "beta" });
    expect(res.status).toBe(200);
    expect(MeetingReassignResponseSchema.parse(await res.json()).meeting).toMatchObject({
      status: "done", routedProjectId: "beta", routeSource: "user", dismissed: false,
    });
    expect(await detail()).toMatchObject({ status: "done", dismissed: false });
  });

  test("reassigning a review_new_project meeting to another project tears down the auto-created project cleanly even with an empty .personal-assistant/wishes.md", async () => {
    const h = makeHarness();
    h.addNote(1, { title: "Auto Created Topic" });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: null,
          confidence: 0.05,
          slug: "auto-topic",
          participants: ["Alex"],
          one_line_summary: "Auto topic",
          candidate_project_ids: ["alpha", "beta"],
          suggested_new_folder_slug: "auto-topic",
          reason: "No match",
        };
      }
      return {
        summary_md: "## Summary\nAuto topic summary.",
        items: [
          mItem({ kind: "todo.add", text: "Auto todo", quote: "ship the feature" }),
          mItem({ kind: "progress.add", date: "2026-12-01", event: "Auto event", quote: "aligned on scope" }),
        ],
      } satisfies MeetingExtraction;
    });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    const autoDir = join(h.root, "auto-topic");
    expect(existsSync(autoDir)).toBe(true);
    // Simulate an empty .personal-assistant/wishes.md present in the auto-created project.
    writeFileSync(join(autoDir, PA_DIR, "wishes.md"), "");

    const res = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" });
    expect(res.status).toBe(200);
    expect(MeetingReassignResponseSchema.parse(await res.json()).meeting).toMatchObject({
      noteId: 1,
      routedProjectId: "beta",
      routeSource: "user",
    });

    // Auto-created project folder, route, and registry entry must be cleanly removed.
    expect(existsSync(autoDir)).toBe(false);
    expect(h.settings.get().routes.routes.map((r) => r.id)).not.toContain("auto-topic");
    expect(h.watcher.registry.resolve("auto-topic", null, true)).toBeUndefined();
    expect(h.db.query("SELECT id FROM triage_items WHERE note_id = 1 AND status = 'pending'").get()).toBeNull();
    expect(existsSync(join(h.betaRoot, ".meetings", "openwhispr-1.md"))).toBe(true);
  });

  test("create_project rollback after partial writes leaves no orphan folder, route, or registry entry", async () => {
    const h = makeHarness();
    h.addNote(1, { title: "Partial Write Rollback" });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    // Simulate a commit failure AFTER synthesizeMeeting writes todos, wishes, timeline, logs, and meeting notes into the newly created project.
    h.db.exec(`
      CREATE TEMP TRIGGER fail_partial_proj_commit
      BEFORE UPDATE ON note_sync_state
      WHEN NEW.routed_project_id = 'partial-proj'
      BEGIN
        SELECT RAISE(ABORT, 'simulated commit failure');
      END;
    `);

    const res = await h.send("POST", "/api/meetings/1/reassign", {
      action: "create_project",
      slug: "partial-proj",
      name: "Partial Proj",
    });
    expect(res.status).toBe(500);
    h.db.exec("DROP TRIGGER IF EXISTS fail_partial_proj_commit");

    // Partial writes must be rolled back completely with no orphan folder, route, registry entry, or index rows.
    expect(existsSync(join(h.root, "partial-proj"))).toBe(false);
    expect(h.settings.get().routes.routes.map((r) => r.id)).not.toContain("partial-proj");
    expect(h.watcher.registry.resolve("partial-proj", null, true)).toBeUndefined();
    const indexedCount = h.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM activity_events WHERE project_id = 'partial-proj'")
      .get();
    expect(indexedCount?.n ?? 0).toBe(0);
    // Original meeting in alpha remains untouched.
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/1")).json()).meeting.routedProjectId).toBe("alpha");
    expect(existsSync(join(h.alphaRoot, ".meetings", "openwhispr-1.md"))).toBe(true);
  });

  test("create_project supports git_init=true, cleans up uncataloged .personal-assistant/timeline.md, and refuses symlinked uncataloged routed_root", async () => {
    const h = makeHarness();
    h.addNote(1, { title: "Git And Uncataloged" });
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    // 1. create_project with git_init: true initializes a git repo with no warning.
    const gitRes = await h.send("POST", "/api/meetings/1/reassign", {
      action: "create_project",
      slug: "git-init-proj",
      name: "Git Init Proj",
      git_init: true,
    });
    expect(gitRes.status).toBe(200);
    const gitBody = MeetingReassignResponseSchema.parse(await gitRes.json());
    expect(gitBody.warning).toBeUndefined();
    expect(gitBody.meeting.routedProjectId).toBe("git-init-proj");
    expect(existsSync(join(h.root, "git-init-proj", ".git"))).toBe(true);

    // 2. Uncataloged discovered project cleans up .personal-assistant/timeline.md as well as meeting files.
    const discDir = h.addDiscoveredProject("uncat-t3", "uncat-disc");
    expect((await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "uncat-disc" })).status).toBe(200);
    const discNote = join(discDir, PA_DIR, "meetings", "openwhispr-1.md");
    const discTimeline = join(discDir, PA_DIR, "timeline.md");
    expect(existsSync(discNote)).toBe(true);
    expect(readFileSync(discTimeline, "utf8")).toContain("<!-- pa:note:1 -->");

    // Remove the discovered project from T3 DB so it becomes uncataloged.
    {
      using t3 = new Database(h.t3DbPath);
      t3.run("DELETE FROM projection_projects WHERE project_id = 'uncat-t3'");
    }
    expect((await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "beta" })).status).toBe(200);
    expect(existsSync(discNote)).toBe(false);
    expect(readFileSync(discTimeline, "utf8")).not.toContain("<!-- pa:note:1 -->");

    // 3. Uncataloged symlinked routed_root must NOT redirect cleanup to another directory.
    const symDiscDir = h.addDiscoveredProject("sym-t3", "sym-disc");
    expect((await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "sym-disc" })).status).toBe(200);
    const victimDir = join(h.root, "victim-dir");
    mkdirSync(join(victimDir, PA_DIR, "meetings", "raw"), { recursive: true });
    const victimNote = join(victimDir, PA_DIR, "meetings", "openwhispr-1.md");
    const victimTimeline = join(victimDir, PA_DIR, "timeline.md");
    const originalNoteContent = readFileSync(join(symDiscDir, PA_DIR, "meetings", "openwhispr-1.md"), "utf8");
    const originalTimelineContent = readFileSync(join(symDiscDir, PA_DIR, "timeline.md"), "utf8");
    writeFileSync(victimNote, originalNoteContent);
    writeFileSync(victimTimeline, originalTimelineContent);

    // Uncatalog sym-disc and replace its folder with a symlink to victimDir.
    {
      using t3 = new Database(h.t3DbPath);
      t3.run("DELETE FROM projection_projects WHERE project_id = 'sym-t3'");
    }
    rmSync(symDiscDir, { recursive: true, force: true });
    symlinkSync(victimDir, symDiscDir);

    const symMove = await h.send("POST", "/api/meetings/1/reassign", { action: "assign", projectId: "alpha" });
    expect(symMove.status).toBe(200);
    expect(MeetingReassignResponseSchema.parse(await symMove.json()).meeting.routedProjectId).toBe("alpha");
    // Victim directory files must remain completely intact (symlink cleanup refused cleanly).
    expect(existsSync(victimNote)).toBe(true);
    expect(readFileSync(victimNote, "utf8")).toBe(originalNoteContent);
    expect(readFileSync(victimTimeline, "utf8")).toBe(originalTimelineContent);
  });
});
