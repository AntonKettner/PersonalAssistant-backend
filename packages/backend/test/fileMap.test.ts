import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { type z } from "zod";
import { createApi } from "../src/api/server";
import { createEventHub } from "../src/api/events";
import { createProjectRegistry } from "../src/core/registry";
import { type MeetingExtraction } from "../src/core/extractMeetings";
import { backupToPaHistory, classifyListWrite, computeEffectiveMap, PA_CONFIG_FILE, PA_DIR, validateMapEntry } from "../src/core/fileMap";
import { type Complete, type ProviderRunner } from "../src/core/providers";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings } from "../src/core/settings";
import { getKv, openState } from "../src/core/state";
import { applyTriage, removeAutoProject } from "../src/core/triage";
import { createVoiceDispatcher } from "../src/voice/dispatch";
import { createOpenWhisprReader, type OpenWhisprNote } from "../src/ingest/openwhispr/db";
import { removeMeetingFiles, synthesizeMeeting } from "../src/ingest/openwhispr/executor";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function tempDir(prefix = "pa-c1b-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runGit(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync({ cmd: ["git", "-C", cwd, ...args], stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

const legacySynthesis = {
  summary_md: "## Summary\n\nDiscussed roadmap and next steps.",
  todo_adds: ["Follow up on spec"],
  todo_completes: [],
  timeline_entries: [{ date: "2026-12-07", event: "Roadmap review" }],
};

const synthesis: MeetingExtraction = {
  summary_md: "## Summary\n\nDiscussed roadmap and next steps.",
  items: [
    { kind: "todo.add", quote: "discussed the roadmap", ref: null, id: null, file: null, heading: null, text: "Follow up on spec", status: null, requester: null, owner: null, due: null, responsibility: null, timing: null, waiting_for_user: null, category: null, wish_ids: null, coverage: null, date: null, event: null },
    { kind: "progress.add", quote: "discussed the roadmap", ref: null, id: null, file: null, heading: null, text: null, status: null, requester: null, owner: null, due: null, responsibility: null, timing: null, waiting_for_user: null, category: null, wish_ids: null, coverage: null, date: "2026-12-07", event: "Roadmap review" },
  ],
};

const classification = {
  project_id: "alpha",
  confidence: 0.9,
  slug: "roadmap",
  candidate_project_ids: ["alpha"],
  suggested_new_folder_slug: "roadmap",
  one_line_summary: "Roadmap",
  participants: [],
  reason: "Matched project",
};

const fakeComplete = (fn: (task: string) => unknown): Complete =>
  async <T,>(task: string, _prompt: string, schema: z.ZodType<T>) => ({
    data: schema.parse(fn(task)),
    providerId: "anthropic",
    model: "test",
  });

function sampleNote(id: number, title = `Meeting ${id}`): OpenWhisprNote {
  return {
    id,
    folder_id: 1,
    folder_name: "Meetings",
    space_id: 1,
    account_id: "acc",
    title,
    content: "",
    created_at: "2026-12-07T10:00:00Z",
    transcript: "We discussed the roadmap and action items.",
    speakers: new Map(),
    session: null,
  };
}

function makeHarness(extraRoutes: object[] = []) {
  const root = tempDir();
  const privat = join(root, "Privat");
  const projects = join(root, "Projects");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const t3DbPath = join(root, "t3.db");
  const owDbPath = join(root, "ow.db");
  mkdirSync(privat, { recursive: true });
  mkdirSync(projects, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const alphaRoot = join(privat, "alpha");
  mkdirSync(alphaRoot, { recursive: true });

  writeFileSync(join(configDir, "config.yaml"), stringify({
    version: 1,
    roots: { privat, projects, extra: [] },
    openwhispr: { enabled: true, db_path: owDbPath, quiet_window_sec: 10, min_words: 1, max_attempts: 3, bundle_ids: ["com.example.ow"] },
    threads: { t3_state_db: t3DbPath },
  }));
  writeFileSync(join(configDir, "routes.yaml"), stringify({
    version: 1,
    routes: [
      { id: "alpha", name: "Alpha", root_path: alphaRoot, openwhispr_folders: ["Alpha"] },
      ...extraRoutes,
    ],
  }));

  const t3 = new Database(t3DbPath);
  t3.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)");
  cleanups.push(() => t3.close());

  const ow = new Database(owDbPath);
  ow.exec(`
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT NOT NULL, space_id INTEGER, account_id TEXT, deleted_at TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, content TEXT, enhanced_content TEXT, transcript TEXT, note_type TEXT, folder_id INTEGER, space_id INTEGER, account_id TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE speaker_mappings (note_id INTEGER, speaker_id TEXT, display_name TEXT);
    INSERT INTO folders VALUES (1, 'Meetings', 1, 'acc', NULL), (2, 'Alpha', 1, 'acc', NULL);
  `);
  cleanups.push(() => ow.close());

  const db = openState(stateDir);
  cleanups.push(() => db.close());

  const settings = loadSettings({ configDir, stateDir, homeDir: root });
  const registry = createProjectRegistry({ db, settings: settings.get, homeDir: root });
  const read = createOpenWhisprReader({
    config: () => settings.get().config.openwhispr,
    routes: () => registry.catalog().map(({ route }) => route),
    homeDir: root,
  });

  let nowMs = 1_700_000_000_000;
  const addNote = (id: number, folderId = 1, title = `Meeting ${id}`) => {
    ow.run("INSERT INTO notes VALUES (?, ?, 'Notes body', '', 'We discussed the roadmap and action items.', 'meeting', ?, 1, 'acc', '2026-12-07T10:00:00Z', '2026-12-07T10:00:00Z', NULL)",
      [id, title, folderId]);
  };

  return {
    root, privat, projects, configDir, stateDir, alphaRoot, t3, ow, db, settings, registry, read, addNote,
    now: () => nowMs,
    advance: (ms: number) => { nowMs += ms; },
  };
}

describe("C1b: Folder and file map", () => {
  test("Proof 1: existing projects with legacy files keep writing the exact same paths and never create .personal-assistant/", async () => {
    const h = makeHarness();
    const legacyDiscovered = join(h.privat, "legacy-proj");
    mkdirSync(join(legacyDiscovered, ".meetings", "raw"), { recursive: true });
    mkdirSync(join(legacyDiscovered, ".todos"), { recursive: true });
    writeFileSync(join(legacyDiscovered, ".todos", "README.md"), "# Existing todos\n");
    writeFileSync(join(legacyDiscovered, ".meetings", "timeline.md"), "# Existing timeline\n");
    runGit(legacyDiscovered, "init", "-q");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-legacy', ?, NULL, NULL)", [legacyDiscovered]);

    const alpha = h.registry.resolve("alpha", null, true);
    const legacy = h.registry.resolve("legacy-proj", null, true);
    expect(alpha?.route).toMatchObject({
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });
    expect(legacy?.route).toMatchObject({
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });

    await synthesizeMeeting({
      note: sampleNote(1, "Legacy sync"),
      route: legacy!.route,
      classification: { ...classification, project_id: "legacy-proj" },
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: legacy!.effectiveMap,
      isFileAllowed: (rel) => h.registry.isFileWriteAllowed("legacy-proj", rel),
      replay: { load: () => undefined, save: () => {} },
    });

    expect(existsSync(join(legacyDiscovered, ".meetings", "openwhispr-1.md"))).toBe(true);
    expect(existsSync(join(legacyDiscovered, ".meetings", "raw", "openwhispr-1.md"))).toBe(true);
    expect(readFileSync(join(legacyDiscovered, ".todos", "README.md"), "utf8")).toContain("Follow up on spec");
    expect(readFileSync(join(legacyDiscovered, ".meetings", "timeline.md"), "utf8")).toContain("Roadmap review");
    expect(existsSync(join(legacyDiscovered, PA_DIR))).toBe(false);
  });

  test("Proof 2: a map change during synthesis requeues with output kept and writes to the new paths without a second model call", async () => {
    const h = makeHarness();
    let completeCalls = 0;
    const providers = {
      complete: fakeComplete((task) => {
        if (task === "synthesis") {
          completeCalls++;
          mkdirSync(join(h.alphaRoot, PA_DIR), { recursive: true });
          writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), stringify({
            id: "alpha",
            map: {
              todo_target: "custom/tasks.md",
              timeline: "custom/timeline.md",
            },
          }));
          return synthesis;
        }
        return classification;
      }),
      previewComplete: fakeComplete(() => classification),
      untrustedReadyAt: () => 0,
    } as unknown as ProviderRunner;

    const watcher = createOpenWhisprWatcher({
      db: h.db, settings: h.settings, read: h.read, providers, stateDir: h.stateDir,
      homeDir: h.root, registry: h.registry, micInUse: async () => [], heartbeat: () => null, now: h.now,
    });

    h.addNote(1, 2, "Mid-flight map change");
    const first = await watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    expect(first.triage).toEqual([]);
    expect(first.processed).toEqual([]);
    expect(completeCalls).toBe(1);
    expect(h.db.query("SELECT status, attempts, next_retry_at FROM note_sync_state WHERE note_id = 1").get())
      .toEqual({ status: "active", attempts: 0, next_retry_at: null });
    expect(h.db.query("SELECT * FROM triage_items WHERE note_id = 1").get()).toBeNull();
    expect(getKv(h.db, "openwhispr_synthesis:1")).not.toBeNull();
    expect(existsSync(join(h.alphaRoot, ".todos", "README.md"))).toBe(false);

    const second = await watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    expect(second.processed).toEqual([1]);
    expect(completeCalls).toBe(1);
    expect(readFileSync(join(h.alphaRoot, "custom", "tasks.md"), "utf8")).toContain("Follow up on spec");
    expect(readFileSync(join(h.alphaRoot, "custom", "timeline.md"), "utf8")).toContain("Roadmap review");
    expect(existsSync(join(h.alphaRoot, ".todos", "README.md"))).toBe(false);
    expect(getKv(h.db, "openwhispr_synthesis:1")).toBeNull();
  });

  test("Proof 3: a tracked referenced file is never written until explicitly allowed; tracked meeting notes are always refused", async () => {
    const h = makeHarness();
    const repo = join(h.privat, "tracked-repo");
    mkdirSync(join(repo, ".todos"), { recursive: true });
    writeFileSync(join(repo, ".todos", "README.md"), "# Tracked Tasks\n");
    runGit(repo, "init", "-q");
    runGit(repo, "add", ".todos/README.md");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-tracked', ?, NULL, NULL)", [repo]);

    const proj = h.registry.resolve("tracked-repo", null, true)!;
    expect(proj.effectiveMap?.todo_target.path).toBe(".todos/README.md");

    const complete = fakeComplete(() => legacySynthesis);

    await synthesizeMeeting({
      note: sampleNote(10, "Tracked check"),
      route: proj.route,
      classification: { ...classification, project_id: "tracked-repo" },
      config: h.settings.get().config,
      complete,
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: proj.effectiveMap,
      isFileAllowed: (rel) => h.registry.isFileWriteAllowed("tracked-repo", rel),
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(join(repo, ".todos", "README.md"), "utf8")).toBe("# Tracked Tasks\n");
    const noteMd = readFileSync(join(repo, PA_DIR, "meetings", "openwhispr-10.md"), "utf8");
    expect(noteMd).toContain("skipped (tracked in Git (read-only))");
    expect(existsSync(join(repo, PA_DIR, "meetings", "raw", "openwhispr-10.md"))).toBe(true);
    expect(readFileSync(join(repo, PA_DIR, "timeline.md"), "utf8")).toContain("Roadmap review");

    h.registry.allowFileWrite("tracked-repo", ".todos/README.md");
    await synthesizeMeeting({
      note: sampleNote(10, "Tracked check"),
      route: proj.route,
      classification: { ...classification, project_id: "tracked-repo" },
      config: h.settings.get().config,
      complete,
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: proj.effectiveMap,
      isFileAllowed: (rel) => h.registry.isFileWriteAllowed("tracked-repo", rel),
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(join(repo, ".todos", "README.md"), "utf8")).toContain("Follow up on spec");

    runGit(h.alphaRoot, "init", "-q");
    mkdirSync(join(h.alphaRoot, ".meetings"), { recursive: true });
    writeFileSync(join(h.alphaRoot, ".meetings", "openwhispr-11.md"), "tracked meeting note");
    runGit(h.alphaRoot, "add", ".meetings/openwhispr-11.md");
    const alpha = h.registry.resolve("alpha", null, true)!;
    await expect(synthesizeMeeting({
      note: sampleNote(11, "Tracked note"),
      route: alpha.route,
      classification,
      config: h.settings.get().config,
      complete,
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: alpha.effectiveMap,
      isFileAllowed: (rel) => h.registry.isFileWriteAllowed("alpha", rel),
      replay: { load: () => undefined, save: () => {} },
    })).rejects.toThrow("tracked");
    expect(readFileSync(join(h.alphaRoot, ".meetings", "openwhispr-11.md"), "utf8")).toBe("tracked meeting note");
  }, 15_000);

  test("Proof 4: a scaffolded project with git_init writes /.personal-assistant/ to .gitignore and never shows a raw transcript in git status", async () => {
    const h = makeHarness();
    const providers = {
      complete: fakeComplete((task) => task === "synthesis" ? synthesis : { ...classification, project_id: "alpha", confidence: 0.4 }),
      previewComplete: fakeComplete(() => classification),
      untrustedReadyAt: () => 0,
    } as unknown as ProviderRunner;

    const watcher = createOpenWhisprWatcher({
      db: h.db, settings: h.settings, read: h.read, providers, stateDir: h.stateDir,
      homeDir: h.root, registry: h.registry, micInUse: async () => [], heartbeat: () => null, now: h.now,
    });

    h.addNote(1, 1, "New project kickoff");
    await watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    const item = h.db.query<{ id: string }, []>("SELECT id FROM triage_items WHERE note_id = 1 AND status = 'pending'").get();
    expect(item).not.toBeNull();

    const result = await applyTriage({
      watcher, settings: h.settings, id: item!.id,
      input: { action: "new_project", name: "Fresh App", parent: "privat", git_init: true },
      homeDir: h.root,
    });
    expect(result.status).toBe("done");
    const freshRoot = join(h.privat, "fresh-app");
    expect(readFileSync(join(freshRoot, ".gitignore"), "utf8")).toBe("/.personal-assistant/\n");
    expect(existsSync(join(freshRoot, ".todos"))).toBe(false);
    expect(existsSync(join(freshRoot, ".meetings"))).toBe(false);
    expect(existsSync(join(freshRoot, PA_DIR, "config.yaml"))).toBe(true);
    expect(existsSync(join(freshRoot, PA_DIR, "meetings", "raw", "openwhispr-1.md"))).toBe(true);
    expect(existsSync(join(freshRoot, PA_DIR, "meetings", "openwhispr-1.md"))).toBe(true);

    const status = runGit(freshRoot, "status", "--porcelain");
    expect(status).not.toContain("openwhispr-1.md");
    expect(status).not.toContain(".personal-assistant");
  });

  test("a root without git that later gets git init adds excludes on the next write instead of refusing", async () => {
    const h = makeHarness();
    const projRoot = join(h.privat, "late-git");
    mkdirSync(projRoot, { recursive: true });
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-late', ?, NULL, NULL)", [projRoot]);
    const proj = h.registry.resolve("late-git", null, true)!;
    const complete = fakeComplete(() => legacySynthesis);

    await synthesizeMeeting({
      note: sampleNote(1, "Before git"),
      route: proj.route,
      classification: { ...classification, project_id: "late-git" },
      config: h.settings.get().config,
      complete,
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: proj.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(existsSync(join(projRoot, PA_DIR, "meetings", "openwhispr-1.md"))).toBe(true);

    runGit(projRoot, "init", "-q");
    await synthesizeMeeting({
      note: sampleNote(2, "After git"),
      route: proj.route,
      classification: { ...classification, project_id: "late-git" },
      config: h.settings.get().config,
      complete,
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: proj.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(join(projRoot, ".git", "info", "exclude"), "utf8")).toContain("/.personal-assistant/\n");
    expect(runGit(projRoot, "status", "--porcelain")).not.toContain(".personal-assistant");
  });

  test("child project owns its files: parent's reference to a child file is read-only and skipped on write", async () => {
    const h = makeHarness();
    const parentRoot = join(h.privat, "habermas");
    const childRoot = join(parentRoot, "frontend");
    mkdirSync(join(parentRoot, "local", ".todos"), { recursive: true });
    mkdirSync(join(childRoot, ".todos"), { recursive: true });
    writeFileSync(join(parentRoot, "local", ".todos", "tasks.md"), "- [ ] Parent task\n");
    writeFileSync(join(childRoot, ".todos", "README.md"), "- [ ] Child task\n");
    mkdirSync(join(parentRoot, PA_DIR), { recursive: true });
    writeFileSync(join(parentRoot, PA_CONFIG_FILE), stringify({
      id: "habermas",
      map: {
        todo_target: "frontend/.todos/README.md",
        todos: ["local/.todos/tasks.md", "frontend/.todos/README.md"],
      },
    }));
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-parent', ?, NULL, NULL)", [parentRoot]);
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-child', ?, NULL, NULL)", [childRoot]);

    const effective = h.registry.effectiveMap("habermas", true)!;
    expect(effective.todo_target.valid).toBe(true);
    expect(effective.todo_target.readOnly).toBe(true);
    expect(effective.todo_target.reason).toContain("frontend");
    const decision = classifyListWrite(effective.todo_target, () => true);
    expect(decision.writable).toBe(false);
    expect(decision.readable).toBe(true);

    const ownTodo = effective.todos.find((t) => t.path === "local/.todos/tasks.md")!;
    expect(ownTodo.valid).toBe(true);
    expect(ownTodo.readOnly).toBe(false);

    // Executing synthesis on parent never modifies child's file and logs to-dos as skipped.
    const parentProj = h.registry.resolve("habermas", null, true)!;
    await synthesizeMeeting({
      note: sampleNote(30, "Parent meeting"),
      route: parentProj.route,
      classification: { ...classification, project_id: "habermas" },
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: parentProj.effectiveMap,
      isFileAllowed: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(join(childRoot, ".todos", "README.md"), "utf8")).toBe("- [ ] Child task\n");
    expect(readFileSync(join(parentRoot, PA_DIR, "meetings", "openwhispr-30.md"), "utf8")).toContain("Owned by child project");
  });

  test("validation on use rejects symlinks to .md files, ENOTDIR, escapes, .git, node_modules, non-.md, and uppercase .Personal-Assistant", () => {
    const h = makeHarness();
    const proj = join(h.privat, "val-proj");
    mkdirSync(join(proj, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(proj, "notes.txt"), "not markdown");
    writeFileSync(join(proj, "README.md"), "# Regular file\n");
    writeFileSync(join(proj, "real.md"), "# Real target\n");
    symlinkSync(join(proj, "real.md"), join(proj, "link.md"));

    const allowed = [h.privat, h.projects];
    expect(validateMapEntry("todo_target", "../escape.md", proj, allowed, [], h.root)).toMatchObject({ valid: false });
    expect(validateMapEntry("todo_target", "node_modules/pkg/todo.md", proj, allowed, [], h.root)).toMatchObject({ valid: false, reason: expect.stringContaining("node_modules") });
    expect(validateMapEntry("todo_target", ".git/config.md", proj, allowed, [], h.root)).toMatchObject({ valid: false });
    expect(validateMapEntry("todo_target", "notes.txt", proj, allowed, [], h.root)).toMatchObject({ valid: false, reason: expect.stringContaining(".md") });
    expect(validateMapEntry("todo_target", "link.md", proj, allowed, [], h.root)).toMatchObject({ valid: false, reason: expect.stringContaining("symlink") });
    expect(validateMapEntry("todo_target", "README.md/tasks.md", proj, allowed, [], h.root)).toMatchObject({ valid: false, reason: expect.stringContaining("not a directory") });
    expect(validateMapEntry("todo_target", ".Personal-Assistant/todos.md", proj, allowed, [], h.root)).toMatchObject({ valid: false, reason: expect.stringContaining("lowercase") });
  });

  test("R1 fixes: ENOTDIR in one project never breaks catalogOf; configError fails closed; HabermasMachine local/.todos/README.md becomes default todo_target", async () => {
    const h = makeHarness();
    const broken = join(h.privat, "broken-pa");
    mkdirSync(broken, { recursive: true });
    // Regular file named .personal-assistant causes ENOTDIR when reading config.yaml.
    writeFileSync(join(broken, PA_DIR), "not a dir");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-broken', ?, NULL, NULL)", [broken]);

    const habermas = join(h.privat, "habermas-main");
    mkdirSync(join(habermas, "local", ".todos"), { recursive: true });
    writeFileSync(join(habermas, "local", ".todos", "README.md"), "# Habermas Tasks\n");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-hm', ?, NULL, NULL)", [habermas]);

    // Catalog builds without throwing despite broken-pa.
    const catalog = h.registry.catalog(true);
    expect(catalog.map((p) => p.route.id)).toContain("alpha");
    expect(catalog.map((p) => p.route.id)).toContain("habermas-main");

    // broken-pa reports configError and fails closed in synthesizeMeeting.
    const brokenProj = h.registry.resolve("broken-pa", null, true)!;
    expect(brokenProj.effectiveMap?.configError).toContain("not a directory");
    await expect(synthesizeMeeting({
      note: sampleNote(40, "Broken"),
      route: brokenProj.route,
      classification: { ...classification, project_id: "broken-pa" },
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: brokenProj.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    })).rejects.toThrow("not a directory");

    // HabermasMachine promotes local/.todos/README.md as its default todo_target and writes there.
    const hm = h.registry.resolve("habermas-main", null, true)!;
    expect(hm.route.todos_path).toBe("local/.todos/README.md");
    await synthesizeMeeting({
      note: sampleNote(41, "Habermas sync"),
      route: hm.route,
      classification: { ...classification, project_id: "habermas-main" },
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: hm.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(join(habermas, "local", ".todos", "README.md"), "utf8")).toContain("Follow up on spec");
  });

  test("R1 fixes: mid-flight child registration changes mapRevision and requeues; custom meetings dir only excludes meeting files", async () => {
    const h = makeHarness();
    const parentRoot = join(h.privat, "parent-live");
    const childRoot = join(parentRoot, "sub");
    mkdirSync(join(childRoot, ".todos"), { recursive: true });
    writeFileSync(join(childRoot, ".todos", "README.md"), "# Sub tasks\n");
    mkdirSync(join(parentRoot, PA_DIR), { recursive: true });
    writeFileSync(join(parentRoot, PA_CONFIG_FILE), stringify({
      id: "parent-live",
      map: { todo_target: "sub/.todos/README.md", meetings: "docs" },
    }));
    runGit(parentRoot, "init", "-q");
    writeFileSync(join(parentRoot, "docs-keep.md"), "unrelated");
    mkdirSync(join(parentRoot, "docs"), { recursive: true });
    writeFileSync(join(parentRoot, "docs", "architecture.md"), "# Architecture\n");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-parent-live', ?, NULL, NULL)", [parentRoot]);

    const beforeRev = h.registry.resolve("parent-live", null, true)!.mapRevision;
    // Register child project -> ownership of sub/.todos/README.md changes from writable to readOnly -> mapRevision MUST change.
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-sub', ?, NULL, NULL)", [childRoot]);
    const afterProj = h.registry.resolve("parent-live", null, true)!;
    expect(afterProj.mapRevision).not.toBe(beforeRev);
    expect(afterProj.effectiveMap?.raw_transcripts.path).toBe("docs/raw");

    // Filing to custom meetings: "docs" must NOT hide unrelated docs/architecture.md from git status.
    await synthesizeMeeting({
      note: sampleNote(50, "Docs meeting"),
      route: afterProj.route,
      classification: { ...classification, project_id: "parent-live" },
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: afterProj.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    const status = runGit(parentRoot, "status", "--porcelain", "-uall");
    expect(status).toContain("docs/architecture.md");
    expect(status).not.toContain("openwhispr-50.md");
  });

  test("R3 fixes: invalid overrides skip without writing fallback; stored C1a map promotes nested README; custom dot-dir uses file-scoped exclude; legacy scaffold cleans up; merge cleanup respects child ownership", async () => {
    const h = makeHarness();

    // 1. Syntactically invalid todo_target ("../escape.md") and timeline (".git/timeline.md") skip with reason instead of writing fallback paths.
    mkdirSync(join(h.alphaRoot, PA_DIR), { recursive: true });
    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), stringify({
      id: "alpha",
      map: { todo_target: "../escape.md", timeline: ".git/timeline.md" },
    }));
    const alpha = h.registry.resolve("alpha", null, true)!;
    await synthesizeMeeting({
      note: sampleNote(60, "Invalid override"),
      route: alpha.route,
      classification,
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: alpha.effectiveMap,
      isFileAllowed: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(existsSync(join(h.alphaRoot, ".todos", "README.md"))).toBe(false);
    expect(existsSync(join(h.alphaRoot, ".meetings", "timeline.md"))).toBe(false);
    const note60 = readFileSync(join(h.alphaRoot, ".meetings", "openwhispr-60.md"), "utf8");
    expect(note60).toContain("skipped (Invalid path:");

    // 2. Pre-C1b stored file_map_json with nested todos README and no todo_target promotes local/.todos/README.md.
    const hmRoot = join(h.privat, "hm-stored");
    mkdirSync(hmRoot, { recursive: true });
    const storedMap = computeEffectiveMap(
      { id: "hm", root: hmRoot, fileMap: [{ kind: "todos", path: "local/.todos/README.md" }] },
      [{ id: "hm", root: hmRoot }],
      [h.privat, h.projects],
      h.root,
    );
    expect(storedMap.todo_target.path).toBe("local/.todos/README.md");

    // 3. Custom hidden dot-dir (".github") uses file-scoped exclude so unrelated .github/ci.yml stays visible in git status.
    const dotProj = join(h.privat, "dot-proj");
    mkdirSync(join(dotProj, ".github"), { recursive: true });
    writeFileSync(join(dotProj, ".github", "ci.yml"), "name: CI\n");
    mkdirSync(join(dotProj, PA_DIR), { recursive: true });
    writeFileSync(join(dotProj, PA_CONFIG_FILE), stringify({ id: "dot-proj", map: { meetings: ".github" } }));
    runGit(dotProj, "init", "-q");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-dot', ?, NULL, NULL)", [dotProj]);
    const dotResolved = h.registry.resolve("dot-proj", null, true)!;
    await synthesizeMeeting({
      note: sampleNote(61, "Dot dir meeting"),
      route: dotResolved.route,
      classification: { ...classification, project_id: "dot-proj" },
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: dotResolved.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    const dotStatus = runGit(dotProj, "status", "--porcelain", "-uall");
    expect(dotStatus).toContain(".github/ci.yml");
    expect(dotStatus).not.toContain("openwhispr-61.md");

    // 4. Legacy pre-C1b scaffold cleans up cleanly via removeAutoProject.
    const legacyScaf = join(h.privat, "legacy-scaf");
    mkdirSync(join(legacyScaf, ".todos"), { recursive: true });
    mkdirSync(join(legacyScaf, ".meetings", "raw"), { recursive: true });
    writeFileSync(join(legacyScaf, "README.md"), "# Legacy Scaf\n");
    writeFileSync(join(legacyScaf, ".gitignore"), "/.meetings/raw/\n");
    writeFileSync(join(legacyScaf, ".todos", "README.md"), "# Tasks\n");
    writeFileSync(join(legacyScaf, ".meetings", "timeline.md"), "# Timeline\n");
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "legacy-scaf", name: "Legacy Scaf", root_path: legacyScaf }] });
    });
    const legacyRoute = h.settings.get().routes.routes.find((r) => r.id === "legacy-scaf")!;
    await removeAutoProject(h.settings, h.registry, { route: legacyRoute, root: legacyScaf }, h.root, "privat");
    expect(existsSync(legacyScaf)).toBe(false);

    // 5. removeMeetingFiles respects live child ownership on historical paths.
    const parentOwn = join(h.privat, "parent-own");
    const childOwn = join(parentOwn, "child");
    mkdirSync(join(childOwn, ".todos"), { recursive: true });
    const childTodos = join(childOwn, ".todos", "README.md");
    const line = "- [ ] Child task <!-- pa id=chld1111 n=62 -->\n";
    writeFileSync(childTodos, line);
    removeMeetingFiles({
      noteId: 62,
      route: { ...legacyRoute, id: "parent-own", root_path: parentOwn, todos_path: "child/.todos/README.md" },
      root: parentOwn,
      config: h.settings.get().config,
      ownership: { raw: "", note: "", timeline: null },
      ownedTodoItems: [{ itemId: "chld1111", text: "Child task", fileRel: "child/.todos/README.md" }],
      homeDir: h.root,
      keepPaths: [],
      childProjects: [{ id: "child", root: childOwn }],
      isFileAllowed: () => true,
    });
    expect(readFileSync(childTodos, "utf8")).toBe(line);
  });

  test("R4 fixes: empty todo_target skips per-entry; removeMeetingFiles preserves child-owned note/raw; backupToPaHistory & HTTP API enforce confinement", async () => {
    const h = makeHarness();

    // 1. Empty todo_target: "" skips to-dos without turning into project-wide configError.
    mkdirSync(join(h.alphaRoot, PA_DIR), { recursive: true });
    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), stringify({ id: "alpha", map: { todo_target: "" } }));
    const alpha = h.registry.resolve("alpha", null, true)!;
    expect(alpha.effectiveMap?.configError).toBeNull();
    expect(alpha.effectiveMap?.todo_target.valid).toBe(false);
    await synthesizeMeeting({
      note: sampleNote(70, "Empty todo target"),
      route: alpha.route,
      classification,
      config: h.settings.get().config,
      complete: fakeComplete(() => legacySynthesis),
      backupDir: join(h.stateDir, "backups"),
      homeDir: h.root,
      stillCurrent: () => true,
      effectiveMap: alpha.effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(existsSync(join(h.alphaRoot, ".meetings", "openwhispr-70.md"))).toBe(true);
    expect(readFileSync(join(h.alphaRoot, ".meetings", "openwhispr-70.md"), "utf8")).toContain("skipped (Invalid path:");
    expect(existsSync(join(h.alphaRoot, ".todos", "README.md"))).toBe(false);

    // 2. removeMeetingFiles preserves child-owned raw/note even when content hash matches.
    const parentOwn = join(h.privat, "parent-note");
    const childOwn = join(parentOwn, "child");
    mkdirSync(join(childOwn, ".meetings", "raw"), { recursive: true });
    const childNote = join(childOwn, ".meetings", "openwhispr-71.md");
    const childRaw = join(childOwn, ".meetings", "raw", "openwhispr-71.md");
    writeFileSync(childNote, "note content");
    writeFileSync(childRaw, "raw content");
    removeMeetingFiles({
      noteId: 71,
      route: { ...alpha.route, id: "parent-note", root_path: parentOwn, notes_dir: "child/.meetings", raw_transcripts_dir: "child/.meetings/raw" },
      root: parentOwn,
      config: h.settings.get().config,
      ownership: {
        raw: Bun.CryptoHasher.hash("sha256", "raw content", "hex"),
        note: Bun.CryptoHasher.hash("sha256", "note content", "hex"),
        timeline: null,
      },
      homeDir: h.root,
      keepPaths: [],
      childProjects: [{ id: "child", root: childOwn }],
    });
    expect(existsSync(childNote)).toBe(true);
    expect(existsSync(childRaw)).toBe(true);

    // 3. backupToPaHistory refuses symlinked .personal-assistant/history without escaping.
    const outside = tempDir("pa-escape-");
    const paProj = join(h.privat, "pa-hist-test");
    mkdirSync(join(paProj, PA_DIR), { recursive: true });
    writeFileSync(join(paProj, PA_DIR, "todos.md"), "- [ ] Task\n");
    symlinkSync(outside, join(paProj, PA_DIR, "history"));
    expect(() => backupToPaHistory(paProj, "pa-hist-test", [h.privat, h.projects], [join(paProj, PA_DIR, "todos.md")], h.root))
      .toThrow("symlink");
    expect(existsSync(join(outside, "0-todos.md"))).toBe(false);

    // 4. HTTP API: GET /api/routes reports configError; GET /api/todos marks configError read-only; POST /api/todos/items returns 422 on symlinked history.
    const providers = {
      complete: fakeComplete(() => legacySynthesis),
      previewComplete: fakeComplete(() => classification),
      untrustedReadyAt: () => 0,
    } as unknown as ProviderRunner;
    const watcher = createOpenWhisprWatcher({
      db: h.db, settings: h.settings, read: h.read, providers, stateDir: h.stateDir,
      homeDir: h.root, registry: h.registry, micInUse: async () => [], heartbeat: () => null, now: h.now,
    });
    const events = createEventHub();
    cleanups.push(() => events.close());
    const secrets = createSecretsStore({ PA_TEST_MODE: "1" });
    const dispatcher = createVoiceDispatcher({
      settings: h.settings.get, secrets: secrets.get, homeDir: h.root,
      socketPath: join(h.stateDir, "pa.sock"), paBin: () => null, resolveCli: () => null,
    });
    const api = createApi({
      db: h.db, settings: h.settings, watcher, dispatcher, secrets, events,
      homeDir: h.root, paBin: () => null, resolveCli: () => null,
    });
    const srv = { timeout: () => {} };

    // Broken config.yaml on alpha -> GET /api/routes shows error & rawGitSafe: false; GET /api/todos flips existing file to editable: false.
    mkdirSync(join(h.alphaRoot, ".todos"), { recursive: true });
    writeFileSync(join(h.alphaRoot, ".todos", "README.md"), "- [ ] Seeded task\n");
    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), stringify({ id: "alpha", map: { raw_transcripts: "../outside", todos: ["tasks.txt"], timeline: "timeline.txt" } }));
    const invalidMapRes = await (await api(new Request("http://localhost/api/routes"), srv)).json() as { pathStatus: { routeId: string; rawGitSafe: boolean; message: string | null }[] };
    const invalidStatus = invalidMapRes.pathStatus.find((p) => p.routeId === "alpha")!;
    expect(invalidStatus.rawGitSafe).toBe(false);
    expect(invalidStatus.message).toContain('Invalid raw_transcripts "../outside"');
    expect(invalidStatus.message).toContain('Invalid todos "tasks.txt"');
    expect(invalidStatus.message).toContain('Invalid timeline "timeline.txt"');

    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), "map: [broken");
    const routesRes = await (await api(new Request("http://localhost/api/routes"), srv)).json() as { pathStatus: { routeId: string; rawGitSafe: boolean; message: string | null }[] };
    const alphaStatus = routesRes.pathStatus.find((p) => p.routeId === "alpha")!;
    expect(alphaStatus.rawGitSafe).toBe(false);
    expect(alphaStatus.message).toContain("invalid YAML");
    const brokenTodosRes = await (await api(new Request("http://localhost/api/todos"), srv)).json() as { projects: { root: string; state: string; editable: boolean }[] };
    expect(brokenTodosRes.projects.find((p) => p.root === h.alphaRoot)).toMatchObject({ state: "ready", editable: false });

    // Unquoted blank YAML `todo_target:` and non-string map values (`false`, `2026`) fail per-entry instead of project-wide configError.
    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), "id: alpha\nmap:\n  todo_target: false\n  todos:\n    - notes.md\n    - 2026\n");
    const badTypes = h.registry.effectiveMap("alpha", true)!;
    expect(badTypes.configError).toBeNull();
    expect(badTypes.todo_target).toMatchObject({ valid: false, reason: "Invalid path: expected a string" });
    expect(badTypes.todos.find((t) => t.path === "notes.md")?.valid).toBe(true);
    expect(badTypes.todos.some((t) => !t.valid && t.reason === "Invalid path: expected a string")).toBe(true);

    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), "id: alpha\nmap:\n  todo_target:\n");
    const blankTarget = h.registry.effectiveMap("alpha", true)!;
    expect(blankTarget.configError).toBeNull();
    expect(blankTarget.todo_target.valid).toBe(false);

    // User-created file under .personal-assistant/history/batch-* is NEVER deleted by removeAutoProject.
    const userHistProj = join(h.privat, "user-hist-scaf");
    mkdirSync(join(userHistProj, PA_DIR, "history", "batch-my-notes"), { recursive: true });
    writeFileSync(join(userHistProj, "README.md"), "# User Hist Scaf\n");
    writeFileSync(join(userHistProj, ".gitignore"), "/.personal-assistant/\n");
    writeFileSync(join(userHistProj, PA_CONFIG_FILE), stringify({ id: "user-hist-scaf" }));
    writeFileSync(join(userHistProj, PA_DIR, "history", "batch-my-notes", "draft.md"), "my draft");
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "user-hist-scaf", name: "User Hist Scaf", root_path: userHistProj }] });
    });
    const histRoute = h.settings.get().routes.routes.find((r) => r.id === "user-hist-scaf")!;
    await removeAutoProject(h.settings, h.registry, { route: histRoute, root: userHistProj }, h.root, "privat");
    expect(readFileSync(join(userHistProj, PA_DIR, "history", "batch-my-notes", "draft.md"), "utf8")).toBe("my draft");

    writeFileSync(join(h.alphaRoot, PA_CONFIG_FILE), stringify({ id: "alpha", map: { todo_target: ".personal-assistant/todos.md" } }));
    writeFileSync(join(h.alphaRoot, PA_DIR, "todos.md"), "- [ ] Item A\n");
    const todosRes = await (await api(new Request("http://localhost/api/todos"), srv)).json() as { projects: { root: string; revision: string; editable: boolean }[] };
    const alphaTodos = todosRes.projects.find((p) => p.root === h.alphaRoot)!;
    expect(alphaTodos.editable).toBe(true);

    // Symlink .personal-assistant/history -> outside; POST /api/todos/items must return 422 (not 500) and never write outside.
    symlinkSync(outside, join(h.alphaRoot, PA_DIR, "history"));
    const session = "11111111-1111-4111-8111-111111111111";
    await api(new Request("http://localhost/api/todos/edit/begin", {
      method: "POST", body: JSON.stringify({ session }), headers: { "content-type": "application/json" },
    }), srv);
    const editRes = await api(new Request("http://localhost/api/todos/items", {
      method: "POST",
      body: JSON.stringify({ root: h.alphaRoot, session, revision: alphaTodos.revision, edit: { type: "set", line: 1, current: "Item A", done: true } }),
      headers: { "content-type": "application/json" },
    }), srv);
    expect(editRes.status).toBe(422);
    expect(readFileSync(join(h.alphaRoot, PA_DIR, "todos.md"), "utf8")).toBe("- [ ] Item A\n");
  });

  test("R7 fixes: edit -> resync -> merge preserves user-edited note backup; blank todos: produces diagnostic", async () => {
    const h = makeHarness();

    // Blank `todos:` in YAML produces diagnostic instead of silently clearing generated todos.
    const hm = join(h.privat, "blank-todos-proj");
    mkdirSync(join(hm, "local", ".todos"), { recursive: true });
    writeFileSync(join(hm, "local", ".todos", "tasks.md"), "- [ ] Task\n");
    mkdirSync(join(hm, PA_DIR), { recursive: true });
    writeFileSync(join(hm, PA_CONFIG_FILE), "id: blank-todos-proj\nmap:\n  todos:\n");
    h.t3.run("INSERT INTO projection_projects VALUES ('t3-bt', ?, NULL, NULL)", [hm]);
    const btMap = h.registry.effectiveMap("blank-todos-proj", true)!;
    expect(btMap.configError).toBeNull();
    expect(btMap.invalid.some((e) => e.kind === "todos" && e.reason === "Invalid path: expected a string")).toBe(true);

    // Edit note in auto-created project -> forceResync -> merge: user's edited backup is preserved!
    const providers = {
      complete: fakeComplete((task) => task === "synthesis" ? synthesis : { ...classification, project_id: null, confidence: 0.05 }),
      previewComplete: fakeComplete(() => classification),
      untrustedReadyAt: () => 0,
    } as unknown as ProviderRunner;
    const watcher = createOpenWhisprWatcher({
      db: h.db, settings: h.settings, read: h.read, providers, stateDir: h.stateDir,
      homeDir: h.root, registry: h.registry, micInUse: async () => [], heartbeat: () => null, now: h.now,
    });
    h.addNote(80, 1, "Auto edit resync merge");
    expect((await watcher.sync({ dryRun: false, noteId: 80, forceResync: false })).processed).toEqual([80]);
    const autoRoot = join(h.privat, "roadmap");
    const notePath = join(autoRoot, PA_DIR, "meetings", "openwhispr-80.md");
    writeFileSync(notePath, "User edited meeting note!\n");
    expect((await watcher.sync({ dryRun: false, noteId: 80, forceResync: true })).processed).toEqual([80]);
    const review = h.db.query<{ id: string }, []>("SELECT id FROM triage_items WHERE note_id = 80 AND status = 'pending'").get()!;
    await applyTriage({ watcher, settings: h.settings, id: review.id, input: { action: "merge", project_id: "alpha" }, homeDir: h.root });
    // Auto-created project folder MUST stay intact and preserve the exact user-edited note in history!
    const histRoot = join(autoRoot, PA_DIR, "history");
    expect(existsSync(histRoot)).toBe(true);
    const savedTexts = readdirSync(histRoot).flatMap((batch) =>
      readdirSync(join(histRoot, batch)).map((f) => readFileSync(join(histRoot, batch, f), "utf8")));
    expect(savedTexts).toContain("User edited meeting note!\n");

    // Hand-edited config.yaml (even just a comment) is preserved by removeAutoProject.
    const commentProj = join(h.privat, "comment-cfg");
    mkdirSync(join(commentProj, PA_DIR), { recursive: true });
    writeFileSync(join(commentProj, "README.md"), "# Comment Cfg\n");
    writeFileSync(join(commentProj, ".gitignore"), "/.personal-assistant/\n");
    writeFileSync(join(commentProj, PA_CONFIG_FILE), "# user comment\nid: comment-cfg\n");
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "comment-cfg", name: "Comment Cfg", root_path: commentProj }] });
    });
    const commentRoute = h.settings.get().routes.routes.find((r) => r.id === "comment-cfg")!;
    await removeAutoProject(h.settings, h.registry, { route: commentRoute, root: commentProj }, h.root, "privat");
    expect(readFileSync(join(commentProj, PA_CONFIG_FILE), "utf8")).toBe("# user comment\nid: comment-cfg\n");

    // Tracked empty .personal-assistant/todos.md inside an enclosing Git repo is NEVER deleted by removeAutoProject.
    const trackedParent = join(h.privat, "enclosing-repo");
    const trackedScaf = join(trackedParent, "tracked-scaf");
    mkdirSync(join(trackedScaf, PA_DIR), { recursive: true });
    writeFileSync(join(trackedScaf, "README.md"), "# Tracked Scaf\n");
    writeFileSync(join(trackedScaf, ".gitignore"), "/.personal-assistant/\n");
    writeFileSync(join(trackedScaf, PA_CONFIG_FILE), stringify({ id: "tracked-scaf" }));
    writeFileSync(join(trackedScaf, PA_DIR, "todos.md"), "");
    runGit(trackedParent, "init", "-q");
    runGit(trackedParent, "add", "-f", `tracked-scaf/${PA_DIR}/todos.md`);
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "tracked-scaf", name: "Tracked Scaf", root_path: trackedScaf }] });
    });
    const trackedRoute = h.settings.get().routes.routes.find((r) => r.id === "tracked-scaf")!;
    await removeAutoProject(h.settings, h.registry, { route: trackedRoute, root: trackedScaf }, h.root, "privat");
    expect(existsSync(join(trackedScaf, PA_DIR, "todos.md"))).toBe(true);
    expect(existsSync(join(trackedScaf, "README.md"))).toBe(true);

    // Tracked hash-matching history backup inside an enclosing Git repo preserves the ENTIRE scaffold (including README.md).
    const trackedHistScaf = join(trackedParent, "tracked-hist-scaf");
    const histBatch = `${PA_DIR}/history/batch-1-test`;
    mkdirSync(join(trackedHistScaf, histBatch), { recursive: true });
    writeFileSync(join(trackedHistScaf, "README.md"), "# Tracked Hist Scaf\n");
    writeFileSync(join(trackedHistScaf, ".gitignore"), "/.personal-assistant/\n");
    writeFileSync(join(trackedHistScaf, PA_CONFIG_FILE), stringify({ id: "tracked-hist-scaf" }));
    const backupRel = `${histBatch}/0-todos.md`;
    writeFileSync(join(trackedHistScaf, backupRel), "backup bytes");
    const backupSha = Bun.CryptoHasher.hash("sha256", "backup bytes", "hex");
    runGit(trackedParent, "add", "-f", `tracked-hist-scaf/${backupRel}`);
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "tracked-hist-scaf", name: "Tracked Hist Scaf", root_path: trackedHistScaf }] });
    });
    const trackedHistRoute = h.settings.get().routes.routes.find((r) => r.id === "tracked-hist-scaf")!;
    await removeAutoProject(h.settings, h.registry, { route: trackedHistRoute, root: trackedHistScaf }, h.root, "privat", [{ path: backupRel, sha256: backupSha }]);
    expect(existsSync(join(trackedHistScaf, backupRel))).toBe(true);
    expect(existsSync(join(trackedHistScaf, "README.md"))).toBe(true);
  });
});
