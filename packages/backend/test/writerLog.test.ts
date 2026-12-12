import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, ProjectRouteSchema, type AppConfig } from "@pa/shared";
import { createApi } from "../src/api/server";
import { createEventHub } from "../src/api/events";
import {
  getIndexedItem,
  indexLogEvents,
  listOwnedItemsForSource,
  listPendingStoredEvents,
  rebuildProjectIndex,
} from "../src/core/activityIndex";
import { appendLogEvents, readProjectLog, type StoredEvent } from "../src/core/activityLog";
import { PA_CONFIG_FILE, PA_DIR } from "../src/core/fileMap";
import { migrateLegacyOwnership, todoOwnershipHash, todoOwnershipToken } from "../src/core/ownershipMigrator";
import { createProjectLocks } from "../src/core/projectLock";
import { createProviderRunner } from "../src/core/providers";
import { createProjectRegistry } from "../src/core/registry";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings, type SettingsStore } from "../src/core/settings";
import { openState, setKv } from "../src/core/state";
import { applyItemsToTimelineFile, applyItemsToTodoFile, applyItemsToWishFile, createProjectWriter } from "../src/core/writer";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { adoptTodosText } from "../src/todos/adopt";
import { parseTodoLines } from "../src/todos/parser";
import { createTodoSessions } from "../src/todos/todosEdit";
import { createVoiceDispatcher } from "../src/voice/dispatch";
import { stringify } from "yaml";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return realpathSync(dir);
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function runGit(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
}

// Only tests that assert Git behavior pass `git: true`; every write into a Git repo costs several git spawns.
function makeEnv(prefix = "pa-c3-", { git = false } = {}) {
  const root = tempDir(prefix);
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const privat = join(root, "Privat");
  const projects = join(root, "Projects");
  const alpha = join(privat, "alpha");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projects, { recursive: true });
  mkdirSync(alpha, { recursive: true });
  if (git) runGit(alpha, "init", "-q");
  writeFileSync(join(configDir, "config.yaml"), stringify({ version: 1, roots: { privat, projects } }));
  writeFileSync(
    join(configDir, "routes.yaml"),
    stringify({
      version: 1,
      routes: [
        {
          id: "alpha",
          name: "Alpha",
          root_path: alpha,
          notes_dir: ".meetings",
          raw_transcripts_dir: ".meetings/raw",
          todos_path: ".todos/README.md",
          timeline_path: ".meetings/timeline.md",
        },
      ],
    }),
  );
  const db = openState(stateDir);
  const settings: SettingsStore = loadSettings({ configDir, stateDir, homeDir: root });
  const registry = createProjectRegistry({ db, settings: settings.get, homeDir: root });
  const locks = createProjectLocks();
  const allowedRoots = () => [privat, projects];
  const todoSessions = createTodoSessions();
  const writer = createProjectWriter({
    db,
    registry,
    allowedRoots,
    backupDir: join(stateDir, "backups"),
    homeDir: root,
    locks,
    hasOpenTodoSession: () => todoSessions.hasActive(),
  });
  const providers = createProviderRunner({ db, config: () => settings.get().config, baseEnv: {}, searchPath: () => "" });
  const watcher = createOpenWhisprWatcher({
    db,
    settings,
    read: () => ({ folders: [], notes: [] }),
    providers,
    stateDir,
    homeDir: root,
    registry,
    locks,
    writer,
    hasOpenTodoSession: () => todoSessions.hasActive(),
  });
  const events = createEventHub();
  const secrets = createSecretsStore();
  const dispatcher = createVoiceDispatcher({
    settings: settings.get,
    secrets: secrets.get,
    paBin: () => null,
    resolveCli: () => null,
    notify: events.notify,
    homeDir: root,
    socketPath: join(stateDir, "pa.sock"),
    osascript: async () => true,
    projects: () => registry.catalog(),
  });
  const handler = createApi({
    db,
    settings,
    watcher,
    dispatcher,
    secrets,
    events,
    homeDir: root,
    resolveCli: () => null,
    paBin: () => null,
    todoSessions,
  });
  const dummyServer = { timeout: () => {} };
  const call = (path: string) => handler(new Request(`http://localhost${path}`), dummyServer);
  const send = (method: string, path: string, body: unknown) =>
    handler(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), dummyServer);
  return { root, privat, projects, alpha, db, settings, registry, locks, writer, watcher, todoSessions, call, send, allowedRoots };
}

describe("C3: One writer, activity log, app edits through it", () => {
  test("Proof 2: an item applied while an editor is open no longer makes unrelated app edits stale, while editing the changed item is still stale", async () => {
    const h = makeEnv("pa-c3-proof2-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    const todosPath = join(h.alpha, ".todos", "README.md");
    writeFileSync(
      todosPath,
      "- [ ] Task A <!-- pa id=aaaa1111 -->\n- [ ] Task B <!-- pa id=bbbb2222 -->\n",
    );

    // 1. Editor opens and reads GET /api/todos (recording revision snapshot R1).
    const initial = (await (await h.call("/api/todos")).json()) as {
      projects: { root: string; revision: string; items: { id: string; line: number; text: string; done: boolean }[] }[];
    };
    const { root, revision: r1 } = initial.projects[0]!;
    const session = "editor-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);

    // 2. While editor is open, another item is applied via the real writer (changing file revision) and Task B is ticked.
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "app", session: "other-writer", occurredAt: new Date().toISOString() },
      adopt: false,
      items: [
        { id: "cccc3333", kind: "todo.add", file: ".todos/README.md", text: "Added while open" },
        { id: "bbbb2222", kind: "todo.done", file: ".todos/README.md", from: false },
      ],
    });

    // 3. User ticks Task A using the OLD revision R1 and OLD line 1 -> succeeds by resolving ID aaaa1111!
    const editA = await h.send("POST", "/api/todos/items", {
      root,
      session,
      revision: r1,
      edit: { type: "set", line: 1, current: "Task A", done: true },
    });
    expect(editA.status).toBe(200);
    expect(await editA.json()).toEqual({ ok: true });
    expect(readFileSync(todosPath, "utf8")).toContain("- [x] Task A <!-- pa id=aaaa1111 -->\n");

    // 4. User tries to tick Task B using the OLD revision R1 -> rejected as stale because Task B itself changed!
    const editB = await h.send("POST", "/api/todos/items", {
      root,
      session,
      revision: r1,
      edit: { type: "set", line: 2, current: "Task B", done: true },
    });
    expect([editB.status, await editB.json()]).toEqual([409, { error: "stale" }]);

    // 5. Activity log recorded the app edit cleanly in .personal-assistant/log/*.jsonl and item_index.
    const logEvents = readProjectLog(h.alpha, h.allowedRoots(), h.root);
    expect(logEvents.some((e) => e.event.type === "applied" && e.event.source.kind === "app" && e.event.itemId === "aaaa1111")).toBe(true);
    expect(getIndexedItem(h.db, "alpha", "aaaa1111")?.status).toBe("done");
    h.db.close();
  });

  test("Proof 3: a crash between store and apply replays harmlessly via sweeper, and preserves human edits", async () => {
    const h = makeEnv("pa-c3-proof3-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    const todosPath = join(h.alpha, ".todos", "README.md");
    writeFileSync(todosPath, "- [ ] Existing human task <!-- pa id=huma1111 -->\n");

    // Simulate a crash right AFTER writing `stored` event (with final IDs) and BEFORE writing todos.md.
    const ts = new Date().toISOString();
    const stored: StoredEvent = {
      v: 1,
      eventId: "evt-crash-1",
      type: "stored",
      ts,
      source: { kind: "meeting", noteId: 88, title: "Crash test", occurredAt: ts },
      items: [
        { id: "crsh1111", kind: "todo.add", file: ".todos/README.md", text: "Crash safe task" },
        { id: "crsh2222", kind: "todo.add", file: ".todos/README.md", text: "Second crash task" },
      ],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [stored], h.root);
    indexLogEvents(h.db, "alpha", [stored]);
    expect(listPendingStoredEvents(h.db, "alpha")).toHaveLength(1);

    // Sweeper replays the stored event -> applies both items.
    const sweep1 = await h.writer.sweepProject("alpha");
    expect(sweep1).toEqual({ processedEvents: 1, appliedCount: 2, deferredCount: 0 });
    expect(listPendingStoredEvents(h.db, "alpha")).toHaveLength(0);
    const afterSweep1 = readFileSync(todosPath, "utf8");
    expect(afterSweep1).toContain("- [ ] Crash safe task <!-- pa id=crsh1111 n=88 -->\n");
    expect(afterSweep1).toContain("- [ ] Second crash task <!-- pa id=crsh2222 n=88 -->\n");

    // Second sweep is a no-op and file is byte-identical.
    const sweep2 = await h.writer.sweepProject("alpha");
    expect(sweep2).toEqual({ processedEvents: 0, appliedCount: 0, deferredCount: 0 });
    expect(readFileSync(todosPath, "utf8")).toBe(afterSweep1);

    // Simulate a crash AFTER file write (and human edited task 1) BEFORE `applied` event was written.
    const humanEdited = afterSweep1.replace("Crash safe task", "Human renamed crash task");
    writeFileSync(todosPath, humanEdited);
    const stored2: StoredEvent = {
      v: 1,
      eventId: "evt-crash-2",
      type: "stored",
      ts,
      source: { kind: "meeting", noteId: 88, title: "Crash test", occurredAt: ts },
      items: [{ id: "crsh1111", kind: "todo.add", file: ".todos/README.md", text: "Crash safe task" }],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [stored2], h.root);
    indexLogEvents(h.db, "alpha", [stored2]);
    await h.writer.sweepProject("alpha");
    // Item ID crsh1111 is already in the file -> replay does NOT duplicate or overwrite the human edit!
    expect(readFileSync(todosPath, "utf8")).toBe(humanEdited);
    h.db.close();
  });

  test("Multi-file To-dos view reads every mapped to-do file and edits non-target mapped files cleanly", async () => {
    const h = makeEnv("pa-c3-multifile-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    mkdirSync(join(h.alpha, PA_DIR), { recursive: true });
    const readmePath = join(h.alpha, ".todos", "README.md");
    const backendPath = join(h.alpha, ".todos", "backend.md");
    writeFileSync(readmePath, "- [ ] Primary task <!-- pa id=prim1111 -->\n");
    writeFileSync(backendPath, "- [ ] Backend task <!-- pa id=back2222 -->\n");
    writeFileSync(
      join(h.alpha, PA_CONFIG_FILE),
      stringify({ id: "alpha", map: { todo_target: ".todos/README.md", todos: [".todos/README.md", ".todos/backend.md"] } }),
    );

    const res = (await (await h.call("/api/todos")).json()) as {
      projects: {
        root: string;
        state: string;
        revision: string;
        items: { id: string; line: number; text: string; done: boolean; file?: string; editable?: boolean; itemRevision?: string }[];
      }[];
    };
    expect(res.projects[0]?.state).toBe("ready");
    expect(res.projects[0]?.items.map((i) => [i.file, i.text, i.editable])).toEqual([
      [".todos/README.md", "Primary task", true],
      [".todos/backend.md", "Backend task", true],
    ]);
    expect(res.projects[0]?.items[1]?.itemRevision).toMatch(/^[0-9a-f]{16}$/);

    // Edit the item in the non-target mapped file `.todos/backend.md` using the `itemRevision` returned by GET /api/todos.
    const session = "multi-session-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const backendItem = res.projects[0]!.items[1]!;
    const editRes = await h.send("POST", "/api/todos/items", {
      root: res.projects[0]!.root,
      session,
      revision: backendItem.itemRevision!,
      file: ".todos/backend.md",
      edit: { type: "set", line: 1, current: "Backend task", done: true },
    });
    expect(editRes.status).toBe(200);
    expect(readFileSync(backendPath, "utf8")).toBe("- [x] Backend task <!-- pa id=back2222 -->\n");
    expect(readFileSync(readmePath, "utf8")).toBe("- [ ] Primary task <!-- pa id=prim1111 -->\n");

    // Sol A1 guard: when two mapped files share identical `(line, current)` and `file` is omitted, refuse without deleting primary!
    writeFileSync(readmePath, "- [ ] Shared text <!-- pa id=prim1111 -->\n");
    writeFileSync(backendPath, "- [ ] Shared text <!-- pa id=back2222 -->\n");
    const ambList = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const ambDel = await h.send("POST", "/api/todos/items", {
      root: ambList.projects[0]!.root,
      session,
      revision: ambList.projects[0]!.revision,
      edit: { type: "delete", line: 1, current: "Shared text" },
    });
    expect([ambDel.status, await ambDel.json()]).toEqual([409, { error: "stale" }]);
    expect(readFileSync(readmePath, "utf8")).toBe("- [ ] Shared text <!-- pa id=prim1111 -->\n");
    expect(readFileSync(backendPath, "utf8")).toBe("- [ ] Shared text <!-- pa id=back2222 -->\n");
    h.db.close();
  });

  test("R1 council regressions: adopt keeps own IDs & in-place edits, sweeper catches JSONL-only crash, guarded removal settles, legacy pa:n migrates, reroute keeps completed tasks, unmarked delete logs", async () => {
    const h = makeEnv("pa-c3-r1-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    const todosPath = join(h.alpha, ".todos", "README.md");

    // 1. Opus B1: adoptTodosText never rekeys an already-indexed unique item or an in-place human-edited unique item.
    const ownTask = "- [ ] Task A <!-- pa id=aaaa1111 n=10 -->\n";
    expect(
      adoptTodosText(ownTask, {
        existingIds: new Set(["aaaa1111"]),
        isIndexedOwner: () => "owner",
      }),
    ).toMatchObject({ changed: false, deduplicated: 0 });
    expect(
      adoptTodosText("- [ ] Human renamed A <!-- pa id=aaaa1111 n=10 -->\n", {
        existingIds: new Set(["aaaa1111"]),
        isIndexedOwner: () => "text_mismatch",
      }),
    ).toMatchObject({ changed: false, deduplicated: 0 });
    // But an ID indexed in another file IS rekeyed.
    const movedCopy = adoptTodosText(ownTask, {
      existingIds: new Set(["aaaa1111"]),
      isIndexedOwner: () => "other_file",
    });
    expect(movedCopy.changed).toBe(true);
    expect(movedCopy.deduplicated).toBe(1);

    // 2. Sol B1: sweeper catches a crash between JSONL append and SQLite indexing (JSONL-only stored event).
    writeFileSync(todosPath, "- [ ] Base <!-- pa id=base1111 -->\n");
    const ts = new Date().toISOString();
    const jsonlOnly: StoredEvent = {
      v: 1,
      eventId: "evt-jsonl-only",
      type: "stored",
      ts,
      source: { kind: "meeting", noteId: 99, title: "JSONL crash", occurredAt: ts },
      items: [{ id: "jsnl1111", kind: "todo.add", file: ".todos/README.md", text: "Recovered from JSONL" }],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [jsonlOnly], h.root);
    // Notice: we intentionally do NOT call indexLogEvents!
    const sweptJsonl = await h.writer.sweepProject("alpha");
    expect(sweptJsonl).toEqual({ processedEvents: 1, appliedCount: 1, deferredCount: 0 });
    expect(readFileSync(todosPath, "utf8")).toContain("- [ ] Recovered from JSONL <!-- pa id=jsnl1111 n=99 -->\n");

    // 3. Sol A2: reroute/removeSourceTodoItems preserves a task the user checked off ([x]).
    writeFileSync(todosPath, readFileSync(todosPath, "utf8").replace("- [ ] Recovered from JSONL", "- [x] Recovered from JSONL"));
    const remCompleted = await h.writer.removeSourceTodoItems({
      projectId: "alpha",
      projectRoot: h.alpha,
      sourceKind: "meeting",
      sourceId: "99",
    });
    expect(remCompleted.removedIds).toEqual([]);
    expect(readFileSync(todosPath, "utf8")).toContain("- [x] Recovered from JSONL <!-- pa id=jsnl1111 n=99 -->\n");

    // 4. Sol B4 / Opus B3: guarded removal of an edited item emits `skipped` (not `undone`), keeps item live in SQLite, and settles pending stored event.
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 99, occurredAt: ts },
      items: [],
      removeIds: ["jsnl1111"],
      adopt: false,
    });
    expect(listPendingStoredEvents(h.db, "alpha")).toHaveLength(0);
    expect(getIndexedItem(h.db, "alpha", "jsnl1111")?.deleted).toBe(false);

    // 5. Sol B2: deleting an unmarked task via POST /api/todos/items writes durable stored + applied activity events.
    writeFileSync(todosPath, "- [ ] Unmarked task\n- [ ] Keep me\n");
    const listRes = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const sess = "unmarked-del-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: sess })).status).toBe(200);
    const delRes = await h.send("POST", "/api/todos/items", {
      root: listRes.projects[0]!.root,
      session: sess,
      revision: listRes.projects[0]!.revision,
      edit: { type: "delete", line: 1, current: "Unmarked task" },
    });
    expect(delRes.status).toBe(200);
    const appEvents = readProjectLog(h.alpha, h.allowedRoots(), h.root);
    expect(appEvents.some((e) => e.event.type === "applied" && e.event.source.kind === "app" && e.event.kind === "todo.delete" && e.event.text === "Unmarked task")).toBe(true);

    // 6. R2 fixes: app-edited meeting task transfers ownership to 'app' so reroute never deletes it.
    expect((await h.send("POST", "/api/todos/edit/end", { session: sess })).status).toBe(200);
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 101, occurredAt: ts },
      items: [{ id: "mted1111", kind: "todo.add", file: ".todos/README.md", text: "Meeting owned task" }],
    });
    const listBeforeApp = (await (await h.call("/api/todos")).json()) as {
      projects: { root: string; revision: string; items: { id: string; line: number; text: string }[] }[];
    };
    const mtItem = listBeforeApp.projects[0]!.items.find((i) => i.id === "mted1111")!;
    const sess2 = "app-edit-mt-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: sess2 })).status).toBe(200);
    const editMt = await h.send("POST", "/api/todos/items", {
      root: listBeforeApp.projects[0]!.root,
      session: sess2,
      revision: listBeforeApp.projects[0]!.revision,
      edit: { type: "set", line: mtItem.line, current: mtItem.text, text: "User edited in app" },
    });
    expect(editMt.status).toBe(200);
    expect(getIndexedItem(h.db, "alpha", "mted1111")?.sourceKind).toBe("app");
    const remAfterApp = await h.writer.removeSourceTodoItems({
      projectId: "alpha",
      projectRoot: h.alpha,
      sourceKind: "meeting",
      sourceId: "101",
    });
    expect(remAfterApp.removedIds).toEqual([]);
    expect(readFileSync(todosPath, "utf8")).toContain("User edited in app");

    // 7. Sol B3 / Opus B4: migrator adopts pre-adoption `<!-- pa:n<id> -->` lines and migrates unique legacy hash to an item ID.
    const migRoot = tempDir("pa-c3-r1-mig-");
    const migConfigDir = join(migRoot, "config");
    const migStateDir = join(migRoot, "state");
    const migPrivat = join(migRoot, "Privat");
    const migProjects = join(migRoot, "Projects");
    const migAlpha = join(migPrivat, "alpha");
    mkdirSync(migConfigDir, { recursive: true });
    mkdirSync(migStateDir, { recursive: true });
    mkdirSync(migProjects, { recursive: true });
    mkdirSync(join(migAlpha, ".todos"), { recursive: true });
    runGit(migAlpha, "init", "-q");
    writeFileSync(join(migConfigDir, "config.yaml"), stringify({ version: 1, roots: { privat: migPrivat, projects: migProjects } }));
    writeFileSync(
      join(migConfigDir, "routes.yaml"),
      stringify({ version: 1, routes: [{ id: "alpha", name: "Alpha", root_path: migAlpha, todos_path: ".todos/README.md", timeline_path: ".meetings/timeline.md" }] }),
    );
    const legacyLine = "- [ ] Pre-adoption legacy task <!-- pa:n42 -->\n";
    const legacyPath = join(migAlpha, ".todos", "README.md");
    writeFileSync(legacyPath, legacyLine);
    const migDb = openState(migStateDir);
    const migSettings = loadSettings({ configDir: migConfigDir, stateDir: migStateDir, homeDir: migRoot });
    const migRegistry = createProjectRegistry({ db: migDb, settings: migSettings.get, homeDir: migRoot });
    setKv(
      migDb,
      "openwhispr_ownership:42",
      JSON.stringify({ raw: "r", note: "n", todos: [Bun.CryptoHasher.hash("sha256", legacyLine, "hex")], todosPath: legacyPath, projectId: "alpha", projectRoot: migAlpha, timeline: null }),
    );
    const migResult = migrateLegacyOwnership({ db: migDb, registry: migRegistry, allowedRoots: [migPrivat, migProjects], homeDir: migRoot });
    expect(migResult).toEqual({ ran: true, migratedItems: 1, skippedAmbiguous: 0 });
    expect(listOwnedItemsForSource(migDb, "alpha", "meeting", "42", "todo")).toHaveLength(1);
    migDb.close();
    h.db.close();
  }, 15_000);

  test("One-way legacy ownership migrator (Rule 2) migrates unique tokens, skips ambiguous ones, strips legacy fields, and runs once", () => {
    const root = tempDir("pa-c3-migrate-");
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const privat = join(root, "Privat");
    const projects = join(root, "Projects");
    const alpha = join(privat, "alpha");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projects, { recursive: true });
    mkdirSync(join(alpha, ".todos"), { recursive: true });
    runGit(alpha, "init", "-q");
    writeFileSync(join(configDir, "config.yaml"), stringify({ version: 1, roots: { privat, projects } }));
    writeFileSync(
      join(configDir, "routes.yaml"),
      stringify({
        version: 1,
        routes: [{ id: "alpha", name: "Alpha", root_path: alpha, todos_path: ".todos/README.md", timeline_path: ".meetings/timeline.md" }],
      }),
    );

    const uniqueLine = "- [ ] Unique legacy task <!-- pa id=uniq1111 n=10 -->\n";
    const dupLine = "- [ ] Duplicate legacy task <!-- pa id=dup11111 n=10 -->\n";
    const todosPath = join(alpha, ".todos", "README.md");
    writeFileSync(todosPath, `${uniqueLine}${dupLine}${dupLine}`);

    const db = openState(stateDir);
    const settings = loadSettings({ configDir, stateDir, homeDir: root });
    const registry = createProjectRegistry({ db, settings: settings.get, homeDir: root });
    // Seed legacy stores (openwhispr_ownership, openwhispr_synthesis pendingTodos, project_alias, note_sync_state).
    db.run("INSERT INTO project_alias (id, root, root_key, project_id) VALUES ('old-alpha', ?, ?, 'alpha')", [alpha, alpha.toLowerCase()]);
    db.run(
      `INSERT INTO note_sync_state (note_id, title, note_created_at, status, transcript_sha256, last_seen_change_at, routed_project_id, routed_root, updated_at)
       VALUES (10, 'Legacy', '2026-12-01 10:00:00', 'done', 'sha', 1, 'old-alpha', ?, 1)`,
      [alpha],
    );
    setKv(
      db,
      "openwhispr_ownership:10",
      JSON.stringify({
        raw: "r",
        note: "n",
        todos: [todoOwnershipToken(uniqueLine), todoOwnershipHash(dupLine)],
        todosPath,
        timeline: null,
      }),
    );
    setKv(
      db,
      "openwhispr_synthesis:10",
      JSON.stringify({
        sha: "sha",
        routeId: "old-alpha",
        output: { summary_md: "s", todo_adds: [], todo_completes: [], timeline_entries: [] },
        pendingTodos: [todoOwnershipToken(uniqueLine)],
        pendingTodosSha: "x",
        pendingTodosPath: todosPath,
        pendingAdds: { "unique legacy task": "uniq1111" },
      }),
    );

    const first = migrateLegacyOwnership({ db, registry, allowedRoots: [privat, projects], homeDir: root });
    expect(first).toEqual({ ran: true, migratedItems: 1, skippedAmbiguous: 1 });

    // Second run is a no-op.
    expect(migrateLegacyOwnership({ db, registry, allowedRoots: [privat, projects], homeDir: root })).toEqual({
      ran: false,
      migratedItems: 0,
      skippedAmbiguous: 0,
    });

    // Unique item is indexed and owned; ambiguous item has no owner and was logged as skipped: ambiguous.
    const owned = listOwnedItemsForSource(db, "alpha", "meeting", "10", "todo");
    expect(owned.map((i) => i.itemId)).toEqual(["uniq1111"]);
    const events = readProjectLog(alpha, [privat, projects], root);
    expect(events.some((e) => e.event.type === "stored" && e.event.migrated === true)).toBe(true);
    expect(events.some((e) => e.event.type === "skipped" && e.event.reason === "ambiguous" && e.event.migrated === true)).toBe(true);

    // Legacy fields were stripped from kv_state.
    const ownRaw = JSON.parse(db.query<{ value: string }, []>("SELECT value FROM kv_state WHERE key = 'openwhispr_ownership:10'").get()!.value) as Record<string, unknown>;
    expect(ownRaw.todos).toBeUndefined();
    expect(ownRaw.todosPath).toBeUndefined();
    const synRaw = JSON.parse(db.query<{ value: string }, []>("SELECT value FROM kv_state WHERE key = 'openwhispr_synthesis:10'").get()!.value) as Record<string, unknown>;
    expect(synRaw.pendingTodos).toBeUndefined();
    expect(synRaw.pendingAdds).toBeUndefined();

    // Rebuildable SQLite index (Rule 1): wipe tables and rebuild from .personal-assistant/log/*.jsonl.
    db.run("DELETE FROM activity_events");
    db.run("DELETE FROM item_index");
    expect(listOwnedItemsForSource(db, "alpha", "meeting", "10", "todo")).toEqual([]);
    const rebuilt = rebuildProjectIndex(db, "alpha", alpha, [privat, projects], root);
    expect(rebuilt.eventCount).toBeGreaterThanOrEqual(3);
    expect(listOwnedItemsForSource(db, "alpha", "meeting", "10", "todo").map((i) => i.itemId)).toEqual(["uniq1111"]);
    db.close();
  });

  test("Open editor defers automated writer items; ending editor session lets sweeper apply them; cross-file removal & Rule 5 dedup", async () => {
    const h = makeEnv("pa-c3-defer-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    const todosPath = join(h.alpha, ".todos", "README.md");
    writeFileSync(todosPath, "- [ ] Human task <!-- pa id=huma1111 -->\n");

    // Open an edit session -> automated storeAndApply defers without touching the file.
    expect(h.todoSessions.begin("sess-defer")).toBe("ok");
    const ts = new Date().toISOString();
    const res = await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 55, title: "Deferred", occurredAt: ts },
      items: [{ id: "defr1111", kind: "todo.add", file: ".todos/README.md", text: "Deferred task" }],
    });
    expect(res.results[0]?.status).toBe("deferred");
    expect(readFileSync(todosPath, "utf8")).toBe("- [ ] Human task <!-- pa id=huma1111 -->\n");

    // End the edit session -> sweeper applies the deferred item cleanly.
    h.todoSessions.end("sess-defer");
    const swept = await h.writer.sweepAll();
    expect(swept).toEqual({ projects: 1, appliedCount: 1, deferredCount: 0 });
    expect(readFileSync(todosPath, "utf8")).toContain("- [ ] Deferred task <!-- pa id=defr1111 n=55 -->\n");

    // Rule 5 duplicate-ID owner reservation via index: copy pasted above original keeps ID on indexed original.
    const orig = "- [ ] Deferred task <!-- pa id=defr1111 n=55 -->\n";
    const copy = "- [ ] Edited copy <!-- pa id=defr1111 n=55 -->\n";
    const adopted = adoptTodosText(`${copy}${orig}`, {
      isIndexedOwner: h.writer.ownerMatcherFor("alpha", ".todos/README.md"),
    });
    const tasks = parseTodoLines(adopted.content).tasks;
    expect(tasks[0]?.marker?.id).not.toBe("defr1111");
    expect(tasks[1]?.marker?.id).toBe("defr1111");

    // Cross-file removal by ID (Rule 4): removeSourceTodoItems removes defr1111 cleanly while preserving human task.
    const removed = await h.writer.removeSourceTodoItems({
      projectId: "alpha",
      projectRoot: h.alpha,
      sourceKind: "meeting",
      sourceId: "55",
    });
    expect(removed.removedIds).toEqual(["defr1111"]);
    expect(readFileSync(todosPath, "utf8")).toBe("- [ ] Human task <!-- pa id=huma1111 -->\n");
    h.db.close();
  });

  test("Pure writer handles wishes (add, status, detail, delete) and timeline blocks idempotently", () => {
    const ts = "2026-12-07T12:00:00.000Z";
    const src = { kind: "thread" as const, threadId: "t-1", occurredAt: ts };
    const wishDoc = "## Wishes\n\n- ⬜ Existing wish <!-- pa id=wish1111 -->\n";
    const w1 = applyItemsToWishFile(
      wishDoc,
      [
        { id: "wish2222", kind: "wish.add", file: "wishes.md", heading: "Wishes", text: "New wish", status: "open" },
        { id: "wish1111", kind: "wish.status", file: "wishes.md", from: "open", status: "done" },
        { id: "wish1111", kind: "wish.detail", file: "wishes.md", text: "Verified in CI" },
      ],
      { source: src },
    );
    expect(w1.results.every((r) => r.status === "applied")).toBe(true);
    expect(w1.content).toContain("- ✅ Existing wish <!-- pa id=wish1111 -->\n  - Verified in CI\n");
    expect(w1.content).toContain("- ⬜ New wish <!-- pa id=wish2222 -->\n");
    // Replay is idempotent.
    const w2 = applyItemsToWishFile(
      w1.content,
      [
        { id: "wish2222", kind: "wish.add", file: "wishes.md", heading: "Wishes", text: "New wish", status: "open" },
        { id: "wish1111", kind: "wish.status", file: "wishes.md", from: "open", status: "done" },
        { id: "wish1111", kind: "wish.detail", file: "wishes.md", text: "Verified in CI" },
      ],
      { source: src },
    );
    expect(w2.changed).toBe(false);
    expect(w2.content).toBe(w1.content);

    // Status change skipped when human changed status away from `from`.
    const skippedStatus = applyItemsToWishFile(
      "- 🟡 Existing wish <!-- pa id=wish1111 -->\n",
      [{ id: "wish1111", kind: "wish.status", file: "wishes.md", from: "open", status: "done" }],
      { source: src },
    );
    expect(skippedStatus.changed).toBe(false);
    expect(skippedStatus.results[0]).toMatchObject({ status: "skipped", reason: "changed_since_digest" });

    // Timeline pure writer is idempotent.
    const tl1 = applyItemsToTimelineFile(
      "# Timeline\n",
      [{ id: "prog1111", kind: "progress.add", file: "timeline.md", date: "2026-12-07", event: "Shipped C3" }],
      { source: { kind: "meeting", noteId: 9, occurredAt: ts } },
    );
    expect(tl1.content).toContain("<!-- pa:note:9 -->\n- 2026-12-07 — Shipped C3\n<!-- /pa:note:9 -->\n");
    const tl2 = applyItemsToTimelineFile(
      tl1.content,
      [{ id: "prog1111", kind: "progress.add", file: "timeline.md", date: "2026-12-07", event: "Shipped C3" }],
      { source: { kind: "meeting", noteId: 9, occurredAt: ts } },
    );
    expect(tl2.changed).toBe(false);
    expect(tl2.content).toBe(tl1.content);
  });

  test("R3 council regressions: moved secondary ambiguity guard, deferred removal after app edit, app stored not swept, unmarked open-editor edit, deferred unmarked completion, truncated JSONL tail", async () => {
    const h = makeEnv("pa-c3-r3-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    mkdirSync(join(h.alpha, PA_DIR), { recursive: true });
    const readmePath = join(h.alpha, ".todos", "README.md");
    const backendPath = join(h.alpha, ".todos", "backend.md");
    writeFileSync(
      join(h.alpha, PA_CONFIG_FILE),
      stringify({ id: "alpha", map: { todo_target: ".todos/README.md", todos: [".todos/README.md", ".todos/backend.md"] } }),
    );

    // 1. Moved secondary task with same text still triggers multi-file ambiguity guard when `file` is omitted.
    writeFileSync(readmePath, "- [ ] Shared task <!-- pa id=prim1111 -->\n");
    writeFileSync(backendPath, "- [ ] Other\n- [ ] Shared task <!-- pa id=back2222 -->\n");
    const list1 = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const sess = "r3-session-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: sess })).status).toBe(200);
    const amb = await h.send("POST", "/api/todos/items", {
      root: list1.projects[0]!.root,
      session: sess,
      revision: list1.projects[0]!.revision,
      edit: { type: "delete", line: 1, current: "Shared task" },
    });
    expect([amb.status, await amb.json()]).toEqual([409, { error: "stale" }]);
    expect(readFileSync(readmePath, "utf8")).toContain("Shared task");
    expect((await h.send("POST", "/api/todos/edit/end", { session: sess })).status).toBe(200);

    // 2. Two sessions read unmarked tasks A & B; saving B stamps A; saving A against original revision still succeeds.
    writeFileSync(readmePath, "- [ ] Unmarked A\n- [ ] Unmarked B\n");
    writeFileSync(backendPath, "- [ ] Distinct secondary\n");
    const list2 = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const r2 = list2.projects[0]!.revision;
    const sA = "r3-sess-a1";
    const sB = "r3-sess-b1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: sA })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/begin", { session: sB })).status).toBe(200);
    expect(
      (await h.send("POST", "/api/todos/items", {
        root: list2.projects[0]!.root,
        session: sB,
        revision: r2,
        edit: { type: "set", line: 2, current: "Unmarked B", done: true },
      })).status,
    ).toBe(200);
    expect(
      (await h.send("POST", "/api/todos/items", {
        root: list2.projects[0]!.root,
        session: sA,
        revision: r2,
        edit: { type: "set", line: 1, current: "Unmarked A", done: true },
      })).status,
    ).toBe(200);
    expect(readFileSync(readmePath, "utf8")).toMatch(/^- \[x\] Unmarked A <!-- pa id=[0-9a-f]{8} -->\n- \[x\] Unmarked B <!-- pa id=[0-9a-f]{8} -->\n$/);
    expect((await h.send("POST", "/api/todos/edit/end", { session: sA })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/end", { session: sB })).status).toBe(200);

    // 3. Deferred meeting removal preserves task edited in app before editor closes.
    const ts = new Date().toISOString();
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 200, occurredAt: ts },
      items: [{ id: "defm1111", kind: "todo.add", file: ".todos/README.md", text: "Will be edited" }],
    });
    const list3 = (await (await h.call("/api/todos")).json()) as {
      projects: { root: string; revision: string; items: { id: string; line: number; text: string }[] }[];
    };
    const defItem = list3.projects[0]!.items.find((i) => i.id === "defm1111")!;
    const sDef = "r3-sess-def1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: sDef })).status).toBe(200);
    // Meeting resync stores a deferred removal while editor is open.
    const defRemEvent: StoredEvent = {
      v: 1,
      eventId: "evt-def-rem",
      type: "stored",
      ts,
      source: { kind: "meeting", noteId: 200, occurredAt: ts },
      items: [],
      removeIds: ["defm1111"],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [defRemEvent], h.root);
    indexLogEvents(h.db, "alpha", [defRemEvent]);
    // User renames defm1111 in the app before closing editor.
    expect(
      (await h.send("POST", "/api/todos/items", {
        root: list3.projects[0]!.root,
        session: sDef,
        revision: list3.projects[0]!.revision,
        edit: { type: "set", line: defItem.line, current: defItem.text, text: "Renamed in app" },
      })).status,
    ).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/end", { session: sDef })).status).toBe(200);
    await h.writer.sweepProject("alpha");
    expect(readFileSync(readmePath, "utf8")).toContain("Renamed in app");

    // 4. Unsettled `app` stored event is never replayed by the sweeper.
    const appCrashEvent: StoredEvent = {
      v: 1,
      eventId: "evt-app-crash",
      type: "stored",
      ts,
      source: { kind: "app", session: "crashed", occurredAt: ts },
      items: [{ id: "defm1111", kind: "todo.delete", file: ".todos/README.md", text: "Renamed in app" }],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [appCrashEvent], h.root);
    indexLogEvents(h.db, "alpha", [appCrashEvent]);
    await h.writer.sweepProject("alpha");
    expect(readFileSync(readmePath, "utf8")).toContain("Renamed in app");

    // 5. Deferred meeting completion of an unmarked task applies cleanly via sweeper when editor closes.
    writeFileSync(readmePath, "- [ ] Unmarked target\n");
    const defDoneEvent: StoredEvent = {
      v: 1,
      eventId: "evt-def-done",
      type: "stored",
      ts,
      source: { kind: "meeting", noteId: 201, occurredAt: ts },
      items: [{ id: "text:unmarked1234", kind: "todo.done", file: ".todos/README.md", text: "Unmarked target", from: false }],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [defDoneEvent], h.root);
    indexLogEvents(h.db, "alpha", [defDoneEvent]);
    await h.writer.sweepProject("alpha");
    expect(readFileSync(readmePath, "utf8")).toBe("- [x] Unmarked target\n");

    // 6. Truncated JSONL tail without trailing newline does not swallow the next appended event.
    const logDir = join(h.alpha, PA_DIR, "log");
    const logFile = join(logDir, `${ts.slice(0, 7)}.jsonl`);
    writeFileSync(logFile, `${readFileSync(logFile, "utf8")}{"truncated":true`);
    appendLogEvents(
      h.alpha,
      "alpha",
      h.allowedRoots(),
      [{ v: 1, eventId: "evt-after-trunc", type: "skipped", ts, source: { kind: "file", occurredAt: ts }, reason: "ok" }],
      h.root,
    );
    expect(readProjectLog(h.alpha, h.allowedRoots(), h.root).some((e) => e.event.eventId === "evt-after-trunc")).toBe(true);
    h.db.close();
  }, 15_000);

  test("R4 council regressions: duplicate unmarked delete stays stale, renamed secondary ambiguity guard, marked done never ticks different ID, committed app write reconciles read-only", async () => {
    const h = makeEnv("pa-c3-r4-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    mkdirSync(join(h.alpha, PA_DIR), { recursive: true });
    const readmePath = join(h.alpha, ".todos", "README.md");
    const backendPath = join(h.alpha, ".todos", "backend.md");
    writeFileSync(
      join(h.alpha, PA_CONFIG_FILE),
      stringify({ id: "alpha", map: { todo_target: ".todos/README.md", todos: [".todos/README.md", ".todos/backend.md"] } }),
    );

    // 1. Two unmarked identical tasks: first delete succeeds & stamps survivor; second stale delete is refused (409 stale).
    writeFileSync(readmePath, "## A\n- [ ] Call supplier\n\n## B\n- [ ] Call supplier\n");
    writeFileSync(backendPath, "- [ ] Other\n");
    const list1 = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const r1 = list1.projects[0]!.revision;
    const s1 = "r4-sess-1a";
    const s2 = "r4-sess-1b";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: s1 })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/begin", { session: s2 })).status).toBe(200);
    expect(
      (await h.send("POST", "/api/todos/items", {
        root: list1.projects[0]!.root,
        session: s1,
        revision: r1,
        edit: { type: "delete", line: 2, current: "Call supplier" },
      })).status,
    ).toBe(200);
    const staleDel = await h.send("POST", "/api/todos/items", {
      root: list1.projects[0]!.root,
      session: s2,
      revision: r1,
      edit: { type: "delete", line: 2, current: "Call supplier" },
    });
    expect([staleDel.status, await staleDel.json()]).toEqual([409, { error: "stale" }]);
    expect(readFileSync(readmePath, "utf8")).toContain("Call supplier");
    expect((await h.send("POST", "/api/todos/edit/end", { session: s1 })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/end", { session: s2 })).status).toBe(200);

    // 2. Secondary task had same title at GET /api/todos, then was renamed on disk -> omitting `file` still refuses without deleting primary.
    writeFileSync(readmePath, "- [ ] Same title <!-- pa id=prim1111 -->\n");
    writeFileSync(backendPath, "- [ ] Same title <!-- pa id=back2222 -->\n");
    const list2 = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    writeFileSync(backendPath, "- [ ] Renamed on disk <!-- pa id=back2222 -->\n");
    const s3 = "r4-sess-2a";
    expect((await h.send("POST", "/api/todos/edit/begin", { session: s3 })).status).toBe(200);
    const ambDel = await h.send("POST", "/api/todos/items", {
      root: list2.projects[0]!.root,
      session: s3,
      revision: list2.projects[0]!.revision,
      edit: { type: "delete", line: 1, current: "Same title" },
    });
    expect([ambDel.status, await ambDel.json()]).toEqual([409, { error: "stale" }]);
    expect(readFileSync(readmePath, "utf8")).toContain("Same title");
    expect((await h.send("POST", "/api/todos/edit/end", { session: s3 })).status).toBe(200);

    // 3. Deferred completion with a real ID that disappeared returns `skipped` and NEVER ticks a different marked task with same text.
    const ts = new Date().toISOString();
    const diffIdDoc = "- [ ] Deploy <!-- pa id=newi9999 -->\n";
    const doneRes = applyItemsToTodoFile(
      diffIdDoc,
      [{ id: "oldi1111", kind: "todo.done", file: ".todos/README.md", text: "Deploy", from: false }],
      { source: { kind: "meeting", noteId: 300, occurredAt: ts } },
    );
    expect(doneRes.changed).toBe(false);
    expect(doneRes.results[0]).toMatchObject({ status: "skipped", reason: "item_not_found" });

    // 4. Crash after app file commit and before `applied` event: sweeper reconciles read-only and transfers ownership to `app`.
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 301, occurredAt: ts },
      items: [{ id: "recc1111", kind: "todo.add", file: ".todos/README.md", text: "Original meeting task" }],
    });
    // Simulate app rename committed on disk + `stored` written, but process crashed before `applied`.
    writeFileSync(readmePath, readFileSync(readmePath, "utf8").replace("Original meeting task", "Committed app rename"));
    const appCommitted: StoredEvent = {
      v: 1,
      eventId: "evt-app-committed",
      type: "stored",
      ts,
      source: { kind: "app", session: "s-crash", occurredAt: ts },
      items: [{ id: "recc1111", kind: "todo.set", file: ".todos/README.md", text: "Committed app rename", done: false }],
    };
    appendLogEvents(h.alpha, "alpha", h.allowedRoots(), [appCommitted], h.root);
    indexLogEvents(h.db, "alpha", [appCommitted]);
    await h.writer.sweepProject("alpha");
    expect(getIndexedItem(h.db, "alpha", "recc1111")).toMatchObject({ sourceKind: "app", text: "Committed app rename" });
    h.db.close();
  }, 15_000);

  test("Property test: randomized edits, copies, human renames, and crash replays never delete human lines, keep untouched bytes identical, and replay idempotently", () => {
    let seed = 20261207;
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % n;
    };
    const ts = "2026-12-07T12:00:00.000Z";
    const src = { kind: "meeting" as const, noteId: 77, occurredAt: ts };

    for (let run = 0; run < 200; run++) {
      const newline = rand(2) === 0 ? "\n" : "\r\n";
      const humanLines = [
        `# Project ${run}`,
        "",
        `- [ ] Human A ${run}`,
        `  - [ ] Nested human ${run}`,
        `- [x] Human done ${run}`,
        "Some prose note.",
      ];
      const baseDoc = humanLines.join(newline) + newline;
      const itemA = { id: `aa${String(run).padStart(6, "0")}`, kind: "todo.add" as const, file: "todos.md", text: `Meeting task A ${run}` };
      const itemB = { id: `bb${String(run).padStart(6, "0")}`, kind: "todo.add" as const, file: "todos.md", text: `Meeting task B ${run}` };

      // Step 1: apply items.
      const first = applyItemsToTodoFile(baseDoc, [itemA, itemB], { source: src });
      expect(first.results.every((r) => r.status === "applied")).toBe(true);
      // Invariant 1 & 2: every untouched human line stays byte-identical!
      for (const hLine of humanLines) {
        if (hLine) expect(first.content).toContain(`${hLine}${newline}`);
      }

      // Invariant 3: immediate replay is strictly idempotent.
      const replay1 = applyItemsToTodoFile(first.content, [itemA, itemB], { source: src });
      expect(replay1.changed).toBe(false);
      expect(replay1.content).toBe(first.content);

      // Step 2: random human mutation (rename itemA, copy itemB, or leave untouched), then try removing [itemA, itemB] with original logged texts.
      let mutated = first.content;
      const action = rand(3);
      if (action === 0) {
        // Human renames itemA -> becomes an edited survivor!
        mutated = mutated.replace(`Meeting task A ${run}`, `Human edited A ${run}`);
      } else if (action === 1) {
        // Human copies itemB verbatim -> duplicate ID is ambiguous!
        const bLine = `- [ ] Meeting task B ${run} <!-- pa id=${itemB.id} n=77 -->${newline}`;
        mutated = `${bLine}${mutated}`;
      }

      const afterRemove = applyItemsToTodoFile(mutated, [], {
        source: src,
        removeIds: [
          { itemId: itemA.id, expectedText: itemA.text },
          { itemId: itemB.id, expectedText: itemB.text },
        ],
      });

      // Human lines are NEVER removed!
      for (const hLine of humanLines) {
        if (hLine) expect(afterRemove.content).toContain(`${hLine}${newline}`);
      }
      // Human-edited survivor is NEVER removed!
      if (action === 0) {
        expect(afterRemove.content).toContain(`Human edited A ${run}`);
      }
      // Ambiguous duplicate copy is NEVER removed!
      if (action === 1) {
        const bCount = parseTodoLines(afterRemove.content).tasks.filter((t) => t.text === `Meeting task B ${run}`).length;
        expect(bCount).toBe(2);
      }

      // Replay of [itemA] after human rename NEVER duplicates or overwrites the survivor!
      if (action === 0) {
        const replayAfterEdit = applyItemsToTodoFile(afterRemove.content, [itemA], { source: src });
        expect(replayAfterEdit.changed).toBe(false);
        expect(replayAfterEdit.content).toContain(`Human edited A ${run}`);
      }
    }
  });

  test("a snooze-only edit writes its marker but logs nothing and leaves other unmarked lines alone", async () => {
    const h = makeEnv("pa-snooze-log-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    mkdirSync(join(h.alpha, PA_DIR), { recursive: true });
    const readmePath = join(h.alpha, ".todos", "README.md");
    writeFileSync(join(h.alpha, PA_CONFIG_FILE), stringify({ id: "alpha", map: { todo_target: ".todos/README.md", todos: [".todos/README.md"] } }));
    writeFileSync(readmePath, "- [ ] Send proposal <!-- pa id=abcd1234 n=42 -->\n- [ ] Hand written\n");
    const list = (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const before = readProjectLog(h.alpha, h.allowedRoots(), h.root).length;
    const session = "snooze-session";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const snoozed = await h.send("POST", "/api/todos/items", {
      root: list.projects[0]!.root,
      session,
      revision: list.projects[0]!.revision,
      edit: { type: "set", line: 1, current: "Send proposal", snoozedUntil: "2026-12-10T09:00:00Z" },
    });
    expect(snoozed.status).toBe(200);
    expect(readFileSync(readmePath, "utf8")).toBe(
      "- [ ] Send proposal <!-- pa id=abcd1234 n=42 snooze=2026-12-10T09:00:00Z -->\n- [ ] Hand written\n",
    );
    expect(readProjectLog(h.alpha, h.allowedRoots(), h.root).length).toBe(before);
    expect((await h.send("POST", "/api/todos/edit/end", { session })).status).toBe(200);
  });
});

describe("AI-derived marker on GET /api/todos", () => {
  test("a meeting to-do stays derived through a tick and loses it on a rewording", async () => {
    const h = makeEnv("pa-derived-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    writeFileSync(join(h.alpha, ".todos", "README.md"), "- [ ] Typed by hand <!-- pa id=hand0001 -->\n");
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 3, title: "Planning", occurredAt: new Date().toISOString() },
      adopt: true,
      items: [{ id: "meet0001", kind: "todo.add", file: ".todos/README.md", text: "Share the  slides" }],
    });
    type Listed = { projects: { root: string; revision: string; items: { id: string; line: number; text: string; derivedFrom?: { kind: string } }[] }[] };
    const list = async () => ((await (await h.call("/api/todos")).json()) as Listed).projects[0]!;
    const derivedOf = async () => Object.fromEntries((await list()).items.map((item) => [item.id, item.derivedFrom?.kind ?? null]));
    expect(await derivedOf()).toEqual({ hand0001: null, meet0001: "meeting" });

    const session = "derived-editor";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const edit = async (change: Record<string, unknown>) => {
      const project = await list();
      const item = project.items.find((entry) => entry.id === "meet0001")!;
      const res = await h.send("POST", "/api/todos/items", {
        root: project.root, session, revision: project.revision, edit: { type: "set", line: item.line, current: item.text, ...change },
      });
      expect(res.status).toBe(200);
    };
    await edit({ done: true });
    expect((await derivedOf()).meet0001).toBe("meeting");
    await edit({ text: "Share the final slides" });
    expect((await derivedOf()).meet0001).toBeNull();
  });

  test("a meeting to-do copied within or across to-do files leaves every copy unmarked", async () => {
    const h = makeEnv("pa-derived-copy-");
    mkdirSync(join(h.alpha, ".todos"), { recursive: true });
    mkdirSync(join(h.alpha, PA_DIR), { recursive: true });
    writeFileSync(join(h.alpha, PA_CONFIG_FILE), stringify({ id: "alpha", map: { todo_target: ".todos/README.md", todos: [".todos/README.md", ".todos/backlog.md"] } }));
    writeFileSync(join(h.alpha, ".todos", "backlog.md"), "");
    writeFileSync(join(h.alpha, ".todos", "README.md"), "- [ ] Typed by hand <!-- pa id=hand0001 -->\n");
    await h.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "meeting", noteId: 3, title: "Planning", occurredAt: new Date().toISOString() },
      adopt: true,
      items: [{ id: "meet0001", kind: "todo.add", file: ".todos/README.md", text: "Share the slides" }],
    });
    type Listed = { projects: { items: { id: string; file?: string; derivedFrom?: { kind: string } }[] }[] };
    const marks = async () =>
      ((await (await h.call("/api/todos")).json()) as Listed).projects[0]!.items
        .filter((item) => item.id === "meet0001")
        .map((item) => [item.file ?? null, item.derivedFrom?.kind ?? null]);
    expect(await marks()).toEqual([[".todos/README.md", "meeting"]]);
    const line = readFileSync(join(h.alpha, ".todos", "README.md"), "utf8").split("\n").find((text) => text.includes("meet0001"))!;
    writeFileSync(join(h.alpha, ".todos", "backlog.md"), `${line}\n`);
    expect((await marks()).map(([, kind]) => kind)).toEqual([null, null]);
    const readme = readFileSync(join(h.alpha, ".todos", "README.md"), "utf8");
    writeFileSync(join(h.alpha, ".todos", "README.md"), `${readme}${line}\n`);
    const copied = await marks();
    expect(copied.length).toBe(1);
    expect(copied.every(([, kind]) => kind === null)).toBe(true);
  });
});
