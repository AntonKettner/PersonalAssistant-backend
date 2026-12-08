import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiErrorSchema,
  HistoryResponseSchema,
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
});
