import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiErrorSchema, InboxResponseSchema, MIGRATIONS, validateConfig, DictationCleanupSchema, type AppConfig, type ProviderId, type SseEvent } from "@pa/shared";
import { stringify } from "yaml";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createProviderRunner } from "../src/core/providers";
import { routeDocument } from "../src/core/router";
import { appendGitExclude, assertRawPathGitSafe, atomicWrite, ensureRawPathGitSafe, WriteConflictError } from "../src/core/safety";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings, resolveRuntimeDirs } from "../src/core/settings";
import { getKv, openState, setKv } from "../src/core/state";
import { applyTriage } from "../src/core/triage";
import { createOpenWhisprReader, transcriptHash } from "../src/ingest/openwhispr/db";
import { applySynthesis, SynthesisQueue } from "../src/ingest/openwhispr/executor";
import { renderTranscript } from "../src/ingest/openwhispr/render";
import { createOpenWhisprWatcher, type RecordingHeartbeat } from "../src/ingest/openwhispr/watcher";
import { createVoiceDispatcher } from "../src/voice/dispatch";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "pa-test-"));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function fakeCli(root: string) {
  // The fake provider reads its fixture via the script location, outside the empty child cwd.
  const cli = join(root, "fake-cli");
  writeFileSync(cli, `#!${process.execPath}
const { appendFileSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const dir = dirname(process.argv[1]);
const args = process.argv.slice(2);
const fixture = JSON.parse(readFileSync(join(dir, "mock.json"), "utf8"));
const prompt = await Bun.stdin.text();
appendFileSync(join(dir, "calls"), JSON.stringify({
  args, prompt, files: readdirSync(process.cwd()), secret: process.env.TEST_SECRET ?? null,
  suppress: process.env.PA_TALKBACK_SUPPRESS,
}) + "\\n");
if (fixture.pause) await Bun.sleep(fixture.pause);
if (fixture.updateDb) {
  const { Database } = require("bun:sqlite");
  const db = new Database(fixture.updateDb);
  if (fixture.updateSql) db.run(fixture.updateSql);
  else db.query("UPDATE notes SET transcript = ? WHERE id = 2").run("replacement transcript");
  db.close();
}
if (fixture.auto) {
  const value = prompt.startsWith("Classify") ? fixture.classification : fixture.synthesis;
  process.stdout.write(JSON.stringify({ structured_output: value }));
} else if (fixture.outFile !== undefined) {
  writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify(fixture.outFile));
} else {
  process.stdout.write(typeof fixture.stdout === "string" ? fixture.stdout : JSON.stringify(fixture.stdout ?? {}));
  if (fixture.stderr) process.stderr.write(JSON.stringify(fixture.stderr));
}
process.exitCode = fixture.exit ?? 0;
`, { mode: 0o700 });
  return {
    cli,
    reply: (data: unknown) => writeFileSync(join(root, "mock.json"), JSON.stringify(data)),
    calls: (): { args: string[]; prompt: string; files: string[]; secret: null; suppress: string }[] =>
      existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(
        (line) => JSON.parse(line)) : [],
  };
}

const classification = {
  project_id: "alpha", confidence: 0.3, slug: "planning", participants: ["Alice"], one_line_summary: "Planning",
  candidate_project_ids: ["alpha"], suggested_new_folder_slug: "planning", reason: "Uncertain match",
};
const legacySynthesis = {
  summary_md: "## Summary\nPlanning",
  timeline_entries: [{ date: "2026-01-01", event: "Agreed on a plan" }],
  todo_adds: ["Publish plan"], todo_completes: [],
};
const synthesis = {
  summary_md: "## Summary\nPlanning",
  items: [
    { kind: "todo.add", quote: "synthetic meeting", ref: null, id: null, file: null, heading: null, text: "Publish plan", status: null, requester: null, owner: null, due: null, responsibility: null, timing: null, waiting_for_user: null, category: null, wish_ids: null, coverage: null, date: null, event: null },
    { kind: "progress.add", quote: "synthetic meeting", ref: null, id: null, file: null, heading: null, text: null, status: null, requester: null, owner: null, due: null, responsibility: null, timing: null, waiting_for_user: null, category: null, wish_ids: null, coverage: null, date: "2026-01-01", event: "Agreed on a plan" },
  ],
};

function fixtureDb(path: string) {
  const db = new Database(path);
  cleanups.push(() => db.close());
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT, space_id INTEGER, account_id TEXT, deleted_at TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, content TEXT, enhanced_content TEXT, transcript TEXT,
      note_type TEXT, folder_id INTEGER, space_id INTEGER, account_id TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE speaker_mappings (note_id INTEGER, speaker_id TEXT, display_name TEXT);
    INSERT INTO folders VALUES (1, 'Meetings', 10, 'a', NULL), (2, 'Alpha', 10, 'a', NULL),
      (3, 'Meetings', 20, 'b', NULL), (4, 'Meetings', 10, 'a', 'deleted'), (5, 'Other', 10, 'a', NULL);
  `);
  const add = (id: number, options: {
    folder?: number; title?: string; content?: string; transcript?: string; space?: number; account?: string; deleted?: boolean;
  } = {}) => db.run(`INSERT INTO notes VALUES (?, ?, ?, '', ?, 'meeting', ?, ?, ?, '2026-01-01', '2026-01-01', ?)`, [
    id, options.title ?? "Planning", options.content ?? "", options.transcript ?? "synthetic meeting words",
    options.folder ?? 1, options.space ?? 10, options.account ?? "a", options.deleted ? "deleted" : null,
  ]);
  const change = (id: number, transcript: string) => db.run("UPDATE notes SET transcript = ? WHERE id = ?", [transcript, id]);
  return { db, add, change };
}

function harness(configExtras: { max_attempts?: number; folder_id?: number } = {}) {
  const root = temp();
  const stateDir = join(root, "state");
  const configDir = join(root, "config");
  const project = join(root, "alpha");
  for (const dir of [stateDir, configDir, project]) mkdirSync(dir);
  const dbPath = join(root, "source.db");
  const source = fixtureDb(dbPath);
  const fake = fakeCli(root);
  const rawConfig = {
    version: 1,
    roots: { privat: root },
    threads: { t3_state_db: join(root, "t3.db") },
    openwhispr: { enabled: true, db_path: dbPath, account_id: "a", space_id: 10, quiet_window_sec: 10, min_words: 2, ...configExtras },
  };
  writeFileSync(join(configDir, "config.yaml"), stringify(rawConfig));
  writeFileSync(join(configDir, "routes.yaml"), stringify({ version: 1, routes: [
    { id: "alpha", root_path: project, tags: ["plan"], openwhispr_folders: ["Alpha"], domains: ["example.test/team"] },
    { id: "beta", root_path: join(root, "beta"), tags: ["beta"], domains: ["example.test/other"] },
  ] }));
  const settings = loadSettings({ configDir, stateDir, homeDir: root });
  const { config } = settings.get();
  const db = openState(stateDir);
  cleanups.push(() => db.close());
  let time = 1000;
  let mic: boolean | null | string[] = false;
  let beat: RecordingHeartbeat | null = null;
  const now = () => time;
  const events: SseEvent[] = [];
  const notify = (event: SseEvent) => events.push(event);
  const providers = createProviderRunner({ db, config: () => config, cliPaths: { anthropic: fake.cli }, now, notify });
  const read = createOpenWhisprReader({ config: () => config.openwhispr, routes: () => settings.get().routes.routes });
  const watcher = createOpenWhisprWatcher({
    db, settings, read, providers, stateDir, homeDir: root, now, notify,
    micInUse: async () => mic === null ? null : Array.isArray(mic) ? mic : mic ? ["com.gizmolabs.openwhispr"] : [],
    heartbeat: () => beat,
  });
  const poll = async () => {
    watcher.poll();
    await watcher.drain();
  };
  const state = (id: number) => db.query<{
    status: string; attempts: number; next_retry_at: number | null; routed_project_id: string | null;
    transcript_sha256: string; applied_sha256: string | null; note_output_path: string; raw_output_path: string; applied_rev: number | null;
  }, [number]>("SELECT * FROM note_sync_state WHERE note_id = ?").get(id);
  const triage = (id: number) => db.query<{ id: string; staged_path: string; reason: string; kind: string; filed_project_id: string | null; confidence: number }, [number]>(
    "SELECT id, staged_path, reason, kind, filed_project_id, confidence FROM triage_items WHERE note_id = ? AND status = 'pending'").get(id);
  return {
    root, db, dbPath, project, source, fake, events, config, settings, read, watcher, poll, state, triage, now,
    advance: (delta: number) => { time += delta; },
    mic: (active: boolean | null | string[]) => { mic = active; },
    heartbeat: (next: RecordingHeartbeat | null) => { beat = next; },
  };
}

function runGit(dir: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(result.stderr.toString());
}

function discoverProject(h: ReturnType<typeof harness>, subpath = "fresh") {
  const project = join(h.root, subpath);
  mkdirSync(project, { recursive: true });
  using t3 = new Database(join(h.root, "t3.db"));
  t3.exec("CREATE TABLE IF NOT EXISTS projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)");
  t3.run("INSERT INTO projection_projects VALUES ('fresh', ?, NULL, NULL)", [project]);
  return project;
}

async function syncToDiscoveredProject(h: ReturnType<typeof harness>) {
  h.source.add(1);
  h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.8, project_id: "fresh" }, synthesis });
  return h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
}

test("settings precedence, personal seeding, and state migrations on reopen", () => {
  const root = temp();
  const dirs = resolveRuntimeDirs({ PA_CONFIG_DIR: join(root, "config"), XDG_CONFIG_HOME: join(root, "unused"),
    XDG_STATE_HOME: join(root, "state") }, root);
  expect(dirs.stateDir).toBe(join(root, "state", "personal-assistant"));
  expect(dirs.configDir).toBe(join(root, "config"));
  const settings = loadSettings(dirs);
  expect(settings.get().routes.routes[0]?.id).toBe("personal");
  expect(settings.get().config.openwhispr.enabled).toBe(true);
  expect(statSync(join(dirs.configDir, "routes.yaml")).mode & 0o777).toBe(0o600);
  mkdirSync(dirs.stateDir, { recursive: true });
  openState(dirs.stateDir).close();
  const db = openState(dirs.stateDir);
  cleanups.push(() => db.close());
  expect(db.query("SELECT version FROM schema_migrations").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }]);
  expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
});

describe("OpenWhispr", () => {
  test("schema check rejects drift and retries the per-poll read once the schema exists", () => {
    const root = temp();
    const path = join(root, "source.db");
    new Database(path).close();
    const logs: string[] = [];
    const config = validateConfig({ version: 1, openwhispr: { db_path: path } });
    const read = createOpenWhisprReader({ config: () => config.openwhispr, routes: () => [], log: (event) => logs.push(event) });
    expect(read()).toBeNull();
    expect(logs).toEqual(["openwhispr.schema"]);
    const source = fixtureDb(path);
    source.add(1);
    expect(read()?.notes.map(({ id }) => id)).toEqual([1]);
    source.change(1, "new words");
    expect(read(1)?.notes[0]?.transcript).toBe("new words");
  });

  test("per-folder seeding and scope cover configured and route folders", async () => {
    const h = harness({ folder_id: 1 });
    h.source.add(1);
    h.source.add(2, { folder: 2 });
    h.source.add(3, { folder: 3, space: 20, account: "b" });
    h.source.add(4, { folder: 4 });
    h.source.add(5, { folder: 5 });
    h.source.add(6, { account: "b" });
    h.source.add(7, { deleted: true });
    h.source.db.run("INSERT INTO speaker_mappings VALUES (2, '0', 'Alice'), (3, '0', 'Bob')");
    await h.poll();
    expect(h.read()?.notes.map(({ id }) => id)).toEqual([1, 2]);
    expect(h.read(3)?.notes).toEqual([]);
    expect(h.read(2)?.notes[0]?.speakers.get("0")).toBe("Alice");
    expect([1, 2, 3, 4, 5].map((id) => getKv(h.db, `openwhispr_seeded_folder:${id}`))).toEqual(["1", "1", null, null, null]);
    expect(h.state(1)?.status).toBe("preexisting");
    expect(h.state(2)?.status).toBe("preexisting");
    expect(h.state(3)).toBeNull();
    h.source.add(8, { folder: 2 });
    await h.poll();
    expect(h.state(8)?.status).toBe("active");
    expect(h.fake.calls()).toHaveLength(0);
  });

  test("poll honors quiet time, mic and terminal states; explicit sync reactivates preexisting and done", async () => {
    const h = harness();
    h.source.add(1, { folder: 2 });
    await h.poll();
    h.source.change(1, "new seed words");
    h.source.add(2, { folder: 2 });
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await h.poll();
    expect(h.state(1)?.status).toBe("preexisting");
    expect(h.fake.calls()).toHaveLength(0);
    h.mic(true);
    h.advance(11_000);
    await h.poll();
    expect(h.state(2)?.status).toBe("active");
    h.mic(false);
    await h.poll();
    const done = h.state(2);
    expect(done?.status).toBe("done");
    expect(h.fake.calls()).toHaveLength(1);
    expect(readFileSync(done?.note_output_path ?? "", "utf8")).toContain("## Task & Timeline Updates Applied");
    h.source.change(2, "edited after apply");
    await h.poll();
    expect(h.state(2)).toMatchObject({ status: "done", transcript_sha256: transcriptHash({ transcript: "edited after apply" }),
      applied_sha256: done?.applied_sha256 });
    expect(h.fake.calls()).toHaveLength(1);
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);
    expect((await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: true })).processed).toEqual([2]);
  });

  test("waiting explains why an active meeting is not filed yet, and status changes are announced", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1, { folder: 2, transcript: "short" });
    h.source.add(2, { folder: 2 });
    await h.poll();
    expect(h.watcher.waiting(1)).toEqual({ reason: "too_short", wordCount: 1, minWords: 2, readyAt: null });
    expect(h.watcher.waiting(2)).toEqual({ reason: "quiet_window", wordCount: null, minWords: null, readyAt: h.now() + 10_000 });
    expect(h.events).toContainEqual({ type: "meeting.updated", noteId: 2, status: "active", sorting: false });
    h.advance(10_000);
    h.mic(true);
    await h.poll();
    expect(h.watcher.waiting(2)?.reason).toBe("queued");
    h.mic(false);
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await h.poll();
    expect(h.state(2)?.status).toBe("done");
    expect(h.watcher.waiting(2)).toBeNull();
    const updates = h.events.filter((event) => event.type === "meeting.updated" && event.noteId === 2);
    expect(updates.slice(-2)).toEqual([
      { type: "meeting.updated", noteId: 2, status: "active", sorting: true },
      { type: "meeting.updated", noteId: 2, status: "done", sorting: false },
    ]);
  });

  test("Tier 3 stages low confidence and restages a changed transcript, then dismiss stays preexisting", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    const pending = h.triage(1);
    expect(pending).not.toBeNull();
    if (!pending) throw new Error("Expected staged triage item");
    expect(h.state(1)?.status).toBe("needs_triage");
    expect(readFileSync(pending.staged_path, "utf8")).toContain("synthetic meeting words");
    h.source.change(1, "new triage snapshot");
    await h.poll();
    expect(h.triage(1)?.id).toBe(pending.id);
    expect(readFileSync(pending.staged_path, "utf8")).toContain("new triage snapshot");
    expect(h.fake.calls()).toHaveLength(1);
    await applyTriage({ watcher: h.watcher, settings: h.settings, id: pending.id, input: { action: "dismiss" } });
    expect(existsSync(pending.staged_path)).toBe(false);
    h.source.change(1, "edited after dismiss");
    await h.poll();
    expect(h.state(1)?.status).toBe("preexisting");
    expect(h.triage(1)).toBeNull();
  });

  test("attach and new-project apply use the FIFO and remove staged files", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.source.add(2);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    const attach = h.triage(1);
    const create = h.triage(2);
    if (!attach || !create) throw new Error("Expected two staged items");
    runGit(h.project, "init", "-q");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: attach.id,
      input: { action: "attach", project_id: "alpha" } })).resolves.toMatchObject({ status: "done" });
    expect(existsSync(attach.staged_path)).toBe(false);
    expect(() => assertRawPathGitSafe(h.state(1)?.raw_output_path ?? "")).not.toThrow();
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: create.id,
      input: { action: "new_project", name: "Alpha", git_init: true } })).rejects.toThrow();
    expect(existsSync(create.staged_path)).toBe(true);
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: create.id,
      input: { action: "new_project", name: "Study Group", git_init: true } })).resolves.toMatchObject({ status: "done" });
    expect(existsSync(create.staged_path)).toBe(false);
    expect(h.settings.get().routes.routes.map(({ id }) => id)).toContain("study-group");
    expect(existsSync(join(h.root, "study-group", ".git", "HEAD"))).toBe(true);
    expect(h.db.query("SELECT resolved_action FROM triage_items WHERE note_id = 2").get()).toEqual({ resolved_action: "new_project" });
  });

  test("a new project that cannot be filed yet is removed, so the same name works on retry", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    const item = h.triage(1);
    if (!item) throw new Error("Expected a staged item");
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "later-sub", root_path: "~/Projects/later/subproject" },
        { id: "stale", root_path: "~/stale/sub" }, { id: "under-scaffold", root_path: "~/Projects/later/README.md/sub" }] });
    });
    writeFileSync(join(h.root, "stale"), "");
    const create = () => applyTriage({ watcher: h.watcher, settings: h.settings, id: item.id,
      input: { action: "new_project", name: "Later", parent: "projects", git_init: true }, homeDir: h.root });

    h.mic(true);
    await expect(create()).rejects.toThrow("not ready to file");
    expect(h.settings.get().routes.routes.map(({ id }) => id)).not.toContain("later");
    expect(existsSync(join(h.root, "Projects", "later"))).toBe(false);
    h.mic(false);
    await expect(create()).resolves.toMatchObject({ status: "done" });
    expect(existsSync(join(h.root, "Projects", "later", ".git", "HEAD"))).toBe(true);
  });

  test("a failed Git init after filing still reports the filing, with a warning", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    const item = h.triage(1);
    if (!item) throw new Error("Expected a staged item");
    const spawnSync = Bun.spawnSync;
    const spy = spyOn(Bun, "spawnSync").mockImplementation(((options: { cmd?: unknown }) =>
      Array.isArray(options.cmd) && options.cmd[1] === "init" ? { success: false } : spawnSync(options as Parameters<typeof spawnSync>[0])) as typeof Bun.spawnSync);
    cleanups.push(() => spy.mockRestore());
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: item.id,
      input: { action: "new_project", name: "Gitless", git_init: true }, homeDir: h.root }))
      .resolves.toMatchObject({ status: "done", warning: "The meeting was filed, but Git initialization failed" });
    expect(h.state(1)?.routed_project_id).toBe("gitless");
  });

  test("a new project never takes the folder of a configured route that does not exist yet", async () => {
    const h = harness();
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes, { id: "client-x", root_path: "~/acme" }] });
    });
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    const item = h.triage(1);
    if (!item) throw new Error("Expected a staged item");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: item.id,
      input: { action: "new_project", name: "Acme" }, homeDir: h.root })).rejects.toThrow("Project folder is already in use");
    expect(h.settings.get().routes.routes.map(({ id }) => id)).not.toContain("acme");
  });

  test("discovered projects that share a folder name are told apart by their parent folder", () => {
    const h = harness();
    discoverProject(h, "client-a/api");
    discoverProject(h, "client-b/api");
    expect(h.watcher.projects(true).filter(({ source }) => source === "discovered").map(({ route }) => route.name).sort())
      .toEqual(["client-a/api", "client-b/api"]);
  });

  test("dry run includes preexisting meetings and leaves settings, project files, and database state alone", async () => {
    const h = harness();
    h.source.add(1, { title: "New topic", transcript: "private synthetic text" });
    h.source.add(2, { title: "Route-specific folder", folder: 2 });
    h.source.add(3, { title: "[plan] Existing project" });
    await h.poll();
    expect(h.state(1)?.status).toBe("preexisting");
    expect(h.state(3)?.status).toBe("preexisting");
    const snapshot = () => ({
      rows: ["note_sync_state", "triage_items", "kv_state", "provider_health", "provider_runs", "project_registry", "project_alias"].map((table) =>
        h.db.query(`SELECT * FROM ${table}`).all()),
      settings: readFileSync(join(h.root, "config", "routes.yaml"), "utf8"),
      projectFiles: readdirSync(h.project, { recursive: true }).sort(),
      inbox: existsSync(join(h.root, "state", "inbox")),
      scaffold: existsSync(join(h.root, "planning")),
    });
    const before = snapshot();
    expect(await h.watcher.sync({ dryRun: true, forceResync: false })).toMatchObject({ processed: [], triage: [] });
    expect(snapshot()).toEqual(before);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.05 }, synthesis });
    const limited = await h.watcher.dryRun({ limit: 1 });
    expect(limited.results.map(({ noteId }) => noteId)).toEqual([3]);
    const result = await h.watcher.dryRun({});
    expect(result).toEqual({ results: [
      { noteId: 3, title: "[plan] Existing project", decision: "auto", projectId: "alpha", confidence: 1,
        candidates: [{ id: "alpha", name: "alpha" }] },
      { noteId: 1, title: "New topic", decision: "new_project", projectId: "planning", confidence: 0.05,
        candidates: [{ id: "alpha", name: "alpha" }] },
    ] });
    expect(JSON.stringify(result)).not.toContain("private synthetic text");
    expect(h.fake.calls()).toHaveLength(1);
    expect(snapshot()).toEqual(before);
    h.fake.reply({ exit: 1, stdout: { error: { code: 429 } } });
    await expect(h.watcher.dryRun({})).rejects.toThrow("quota");
    expect(snapshot()).toEqual(before);
  });

  test("discovered destinations get excludes, stay registered when T3 archives them, and can be selected through triage", async () => {
    const h = harness();
    const t3Path = join(h.root, "t3.db");
    using t3 = new Database(t3Path);
    t3.exec("CREATE TABLE IF NOT EXISTS projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)");
    const fresh = join(h.root, "fresh");
    mkdirSync(fresh);
    runGit(fresh, "init", "-q");
    t3.run("INSERT INTO projection_projects VALUES ('fresh', ?, NULL, NULL)", [fresh]);
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.8, project_id: "fresh" }, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "fresh" });
    const exclude = readFileSync(join(fresh, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/.personal-assistant/\n");

    h.source.add(2);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: false });
    const pending = h.triage(2);
    if (!pending) throw new Error("Expected fixture triage");
    t3.run("UPDATE projection_projects SET archived_at = 'now'");
    expect(h.watcher.projects(true).map(({ route }) => route.id)).toEqual(["alpha", "beta", "fresh"]);
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: pending.id,
      input: { action: "attach", project_id: "fresh" } })).resolves.toMatchObject({ status: "done" });
    expect(existsSync(join(fresh, ".personal-assistant", "meetings", "openwhispr-2.md"))).toBe(true);
  }, 15000);

  test("a discovered project with tracked todos leaves todos untouched and logs them as skipped", async () => {
    const h = harness();
    const project = discoverProject(h);
    runGit(project, "init", "-q");
    const todos = join(project, ".todos", "README.md");
    mkdirSync(join(project, ".todos"));
    writeFileSync(todos, "# Tracked tasks\n");
    runGit(project, "add", "--", todos);

    expect((await syncToDiscoveredProject(h)).processed).toEqual([1]);
    expect(readFileSync(todos, "utf8")).toBe("# Tracked tasks\n");
    const note = readFileSync(join(project, ".personal-assistant", "meetings", "openwhispr-1.md"), "utf8");
    expect(note).toContain("skipped (tracked in Git (read-only))");
  });

  test("a discovered project with symlinked todos skips the symlink and never modifies its target", async () => {
    const h = harness();
    const project = discoverProject(h);
    const readme = join(project, "README.md");
    mkdirSync(join(project, ".todos"));
    writeFileSync(readme, "# Project README\n");
    symlinkSync("../README.md", join(project, ".todos", "README.md"));

    expect((await syncToDiscoveredProject(h)).processed).toEqual([1]);
    expect(readFileSync(readme, "utf8")).toBe("# Project README\n");
    expect(existsSync(join(project, ".personal-assistant", "meetings", "openwhispr-1.md"))).toBe(true);
  });

  test("a discovered project inside a Git worktree uses the enclosing worktree's exclude file", async () => {
    const h = harness();
    const project = discoverProject(h, "parent/fresh");
    const parent = join(h.root, "parent");
    runGit(parent, "init", "-q");

    expect((await syncToDiscoveredProject(h)).processed).toEqual([1]);
    const exclude = readFileSync(join(parent, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/fresh/.personal-assistant/\n");
    for (const path of [".personal-assistant/meetings/raw/openwhispr-1.md", ".personal-assistant/meetings/openwhispr-1.md", ".personal-assistant/timeline.md", ".personal-assistant/todos.md"]) {
      expect(existsSync(join(project, path))).toBe(true);
      runGit(parent, "check-ignore", "-q", "--", join("fresh", path));
    }
  });

  test("a Git ignore negation for temporary files sends a discovered meeting to the Inbox before writing", async () => {
    const h = harness();
    const project = discoverProject(h);
    runGit(project, "init", "-q");
    writeFileSync(join(project, ".gitignore"), "!/.personal-assistant/\n/.personal-assistant/*\n!/.personal-assistant/.pa-*.tmp\n");

    expect((await syncToDiscoveredProject(h)).triage).toEqual([1]);
    expect(h.triage(1)).toMatchObject({ kind: "choose_project", reason: expect.stringContaining("not ignored") });
    expect(readdirSync(project).sort()).toEqual([".git", ".gitignore"]);
  });

  test("low confidence files an auto-created project, with a pending review and a safe merge", async () => {
    const h = harness();
    const low = { ...classification, confidence: 0.05, project_id: null };
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification: low, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    const original = join(h.root, "planning");
    const review = h.triage(1);
    if (!review) throw new Error("Expected review for auto-created project");
    expect(review).toMatchObject({ kind: "review_new_project", filed_project_id: "planning", confidence: 0 });
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "planning" });
    expect(readFileSync(join(original, ".personal-assistant", "meetings", "openwhispr-1.md"), "utf8")).toContain("one_line_summary: Planning");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: review.id,
      input: { action: "attach", project_id: "alpha" } })).rejects.toThrow("unavailable");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: review.id,
      input: { action: "merge", project_id: "planning" } })).rejects.toThrow("different project");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: review.id,
      input: { action: "merge", project_id: "alpha" } })).resolves.toMatchObject({ status: "done" });
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "alpha" });
    expect(h.triage(1)).toBeNull();
    expect(existsSync(join(h.project, ".meetings", "openwhispr-1.md"))).toBe(true);
    expect(existsSync(original)).toBe(false);
    expect(h.settings.get().routes.routes.map(({ id }) => id)).toEqual(["alpha", "beta"]);
  });

  test("auto-created projects use fresh IDs and folders when meetings share a suggested slug", async () => {
    const h = harness();
    const existing = join(h.root, "planning");
    mkdirSync(existing);
    writeFileSync(join(existing, "README.md"), "# Existing project\n");
    h.source.add(1);
    h.source.add(2);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.05 }, synthesis });

    expect((await h.watcher.sync({ dryRun: false, forceResync: false })).processed.sort()).toEqual([1, 2]);
    const filed = [1, 2].map((noteId) => {
      const item = h.triage(noteId);
      expect(item).toMatchObject({ kind: "review_new_project" });
      expect(h.state(noteId)?.routed_project_id).toBe(item?.filed_project_id ?? undefined);
      expect(existsSync(join(h.root, item?.filed_project_id ?? "", ".personal-assistant", "meetings", `openwhispr-${noteId}.md`))).toBe(true);
      return item?.filed_project_id;
    });
    expect(filed.sort()).toEqual(["planning-2", "planning-3"]);
    expect(readdirSync(existing)).toEqual(["README.md"]);
  });

  test("auto-created projects skip configured roots and configured or discovered IDs", async () => {
    const h = harness();
    await h.settings.updateRoutes((validate) => {
      const { routes } = h.settings.get();
      return validate({ ...routes, routes: [...routes.routes,
        { id: "future", root_path: "~/Planning" },
        { id: "planning-2", name: "Reserved ID", root_path: join(h.root, "reserved") },
      ] });
    });
    discoverProject(h, "nested/planning-3");
    h.source.add(1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.05 }, synthesis });

    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);
    expect(h.state(1)?.routed_project_id).toBe("planning-4");
    expect(existsSync(join(h.root, "planning"))).toBe(false);
    expect(existsSync(join(h.root, "planning-4", ".personal-assistant", "meetings", "openwhispr-1.md"))).toBe(true);
  });

  test("merge preserves source edits, added files, and tasks belonging to another note", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.01 }, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    const original = join(h.root, "planning");
    const review = h.triage(1);
    if (!review) throw new Error("Expected review for auto-created project");
    const edited = join(original, ".personal-assistant", "meetings", "openwhispr-1.md");
    const todos = join(original, ".personal-assistant", "todos.md");
    const timeline = join(original, ".personal-assistant", "timeline.md");
    writeFileSync(edited, "user-edited note");
    writeFileSync(join(original, "user-file.txt"), "custom content");
    writeFileSync(todos, "- [ ] Unrelated task <!-- pa:n2 -->\n", { flag: "a" });
    writeFileSync(timeline, "- A user added this\n", { flag: "a" });
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: review.id,
      input: { action: "merge", project_id: "alpha" } })).resolves.toMatchObject({ status: "done" });
    expect(readFileSync(edited, "utf8")).toBe("user-edited note");
    expect(readFileSync(join(original, "user-file.txt"), "utf8")).toBe("custom content");
    expect(readFileSync(todos, "utf8")).toBe("- [ ] Unrelated task <!-- pa:n2 -->\n");
    expect(readFileSync(timeline, "utf8")).toBe("- A user added this\n");
    expect(existsSync(join(original, ".personal-assistant", "meetings", "raw", "openwhispr-1.md"))).toBe(false);
    expect(h.settings.get().routes.routes.map(({ id }) => id)).toContain("planning");
  });

  test("a settings write failure during merge cleanup leaves the destination filed and the review resolved", async () => {
    const h = harness();
    h.source.add(1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.01 }, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    const review = h.triage(1);
    if (!review) throw new Error("Expected review for auto-created project");
    const original = join(h.root, "planning", ".personal-assistant", "meetings", "openwhispr-1.md");
    expect(existsSync(original)).toBe(true);
    writeFileSync(join(h.root, "config", "routes.yaml"), "routes: [");

    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: review.id,
      input: { action: "merge", project_id: "alpha" } })).resolves.toMatchObject({ status: "done" });
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "alpha" });
    expect(h.db.query("SELECT status, resolved_action FROM triage_items WHERE id = ?").get(review.id))
      .toEqual({ status: "resolved", resolved_action: "merge" });
    expect(existsSync(join(h.project, ".meetings", "openwhispr-1.md"))).toBe(true);
    expect(existsSync(original)).toBe(false);
    expect(existsSync(join(h.root, "planning", "README.md"))).toBe(true);
  });

  test("failed triage filings return a conflict and keep the same Inbox item pending", async () => {
    const h = harness({ max_attempts: 1 });
    for (const id of [1, 2, 3]) h.source.add(id);
    const sync = (noteId: number) => h.watcher.sync({ dryRun: false, noteId, forceResync: false });
    h.fake.reply({ auto: true, classification, synthesis });
    await sync(1);
    await sync(2);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.05 }, synthesis });
    await sync(3);

    const events = createEventHub();
    cleanups.push(() => events.close());
    const secrets = createSecretsStore({ PA_TEST_MODE: "1" });
    const dispatcher = createVoiceDispatcher({ settings: h.settings.get, secrets: secrets.get, homeDir: h.root,
      socketPath: join(h.root, "state", "pa.sock"), paBin: () => null, resolveCli: () => null });
    const api = createApi({ db: h.db, settings: h.settings, watcher: h.watcher, dispatcher, secrets, events, homeDir: h.root,
      paBin: () => null, resolveCli: () => null });
    const timeouts: number[] = [];
    const server = { timeout: (_request: Request, seconds: number) => timeouts.push(seconds) };
    const apply = (id: string, body: object) => api(new Request(`http://localhost/api/triage/${id}/apply`, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    }), server);
    const cases = [
      [1, { action: "attach", project_id: "alpha" }],
      [2, { action: "new_project", name: "New fixture" }],
      [3, { action: "merge", project_id: "alpha" }],
    ] as const;
    h.fake.reply({ stdout: { structured_output: {} } });
    for (const [noteId, action] of cases) {
      const item = h.triage(noteId);
      if (!item) throw new Error("Expected pending triage");
      const response = await apply(item.id, action);
      expect(response.status).toBe(409);
      expect(ApiErrorSchema.parse(await response.json()).error.code).toBe("CONFLICT");
      expect(h.triage(noteId)).toEqual(item);
      expect(h.state(noteId)?.status).toBe(noteId === 3 ? "done" : "needs_triage");
      if (item.staged_path) expect(existsSync(item.staged_path)).toBe(true);
    }
    expect(timeouts).toEqual([0, 0, 0]);
    expect(existsSync(join(h.root, "planning", ".personal-assistant", "meetings", "openwhispr-3.md"))).toBe(true);
    const inbox = await api(new Request("http://localhost/api/inbox"), server);
    expect(InboxResponseSchema.parse(await inbox.json()).triage.map(({ noteId }) => noteId).sort()).toEqual([1, 2, 3]);
  });

  test("dismissing a review keeps the filed meeting and its route", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.01 }, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    const pending = h.triage(1);
    if (!pending) throw new Error("Expected review for auto-created project");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: pending.id,
      input: { action: "dismiss" } })).resolves.toEqual({ status: "done" });
    expect(h.triage(1)).toBeNull();
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "planning" });
    expect(existsSync(join(h.root, "planning", ".personal-assistant", "meetings", "openwhispr-1.md"))).toBe(true);
  });

  test("confinement failure stages triage without calling synthesis or spending an attempt", async () => {
    const h = harness();
    symlinkSync(h.root, join(h.project, ".meetings"));
    await h.poll();
    h.source.add(1, { folder: 2 });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "needs_triage", attempts: 0 });
    expect(h.triage(1)?.reason).toMatch(/symlink|unconfined/i);
    expect(h.fake.calls()).toHaveLength(0);
  });

  test("tracked raw path stages triage without modifying the tracked content", async () => {
    const h = harness();
    runGit(h.project, "init", "-q");
    const rawDir = join(h.project, ".meetings", "raw");
    const raw = join(rawDir, "openwhispr-1.md");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(raw, "tracked file");
    runGit(h.project, "add", "--", raw);
    await h.poll();
    h.source.add(1, { folder: 2 });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "needs_triage", attempts: 0 });
    expect(h.triage(1)?.reason).toContain("tracked");
    expect(readFileSync(raw, "utf8")).toBe("tracked file");
  });

  test("transcript hash change during provider call aborts all project writes", async () => {
    const h = harness();
    await h.poll();
    h.source.add(2, { folder: 2 });
    await h.poll();
    h.fake.reply({ stdout: { structured_output: synthesis }, updateDb: h.dbPath });
    h.advance(10_000);
    await h.poll();
    expect(h.state(2)).toMatchObject({ status: "active", attempts: 0 });
    expect(existsSync(join(h.project, ".meetings"))).toBe(false);
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    expect(h.state(2)?.status).toBe("done");
  });

  test("cooldown and quota are free, invalid output spends attempts, failed changes stay failed until retry", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1, { folder: 2 });
    await h.poll();
    h.advance(10_000);
    h.fake.reply({ stderr: { error: { status: 429 } }, exit: 1 });
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "active", attempts: 0, next_retry_at: h.now() + 900_000 });
    await h.poll();
    expect(h.fake.calls()).toHaveLength(1);
    h.fake.reply({ stdout: { is_error: true, result: "quota exceeded" }, exit: 1 });
    h.advance(900_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "active", attempts: 1, next_retry_at: h.now() + 600_000 });
    h.advance(600_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "active", attempts: 2, next_retry_at: h.now() + 1_800_000 });
    h.advance(1_800_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "failed", attempts: 3, next_retry_at: null });
    h.source.change(1, "yet another transcript");
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "failed", attempts: 3 });
    expect(h.watcher.waiting(1)).toBeNull();
    h.config.openwhispr.enabled = false;
    expect(h.watcher.waiting(1)?.reason).toBe("paused");
    h.config.openwhispr.enabled = true;
    expect(h.events.some((event) => event.type === "inbox.updated" && event.pendingCount === 1)).toBe(true);
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await expect(h.watcher.retry(1)).resolves.toBe("done");
  });

  test("changing an active transcript resets backoff and keeps its assigned project", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1, { folder: 2 });
    await h.poll();
    h.advance(10_000);
    h.fake.reply({ stdout: { result: {} } });
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "active", attempts: 1, routed_project_id: "alpha" });
    h.source.change(1, "another synthetic transcript");
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "active", attempts: 0, routed_project_id: "alpha", next_retry_at: null });
  });
});

test("Tier 1 matches folder, explicit tags and a unique URL scope; ties and headings fall through", async () => {
  const h = harness();
  const { routes } = h.settings.get().routes;
  const runner = createProviderRunner({ config: () => h.config, db: h.db, cliPaths: { anthropic: h.fake.cli } });
  const route = (overrides: Partial<Parameters<typeof routeDocument>[0]>) => routeDocument(
    { title: "Planning", content: "", transcript: "text", ...overrides }, routes, h.config, runner.complete);
  expect((await route({ folder: "alpha" })).route?.id).toBe("alpha");
  expect((await route({ title: "Planning [plan]" })).route?.id).toBe("alpha");
  expect((await route({ content: "Line one\n# Heading\nUse #beta" })).route?.id).toBe("beta");
  expect((await route({ whereFroms: ["https://example.test/team/file"] })).route?.id).toBe("alpha");
  expect(h.fake.calls()).toHaveLength(0);
  h.fake.reply({ stdout: { structured_output: classification } });
  expect((await route({ title: "Planning [beta]", folder: "Alpha" })).route).toBeUndefined();
  expect((await route({ content: "# Heading [plan]\nLine 2\nLine 3\n[plan]", whereFroms: ["https://example.test/teammate"] })).route).toBeUndefined();
  expect(h.fake.calls()).toHaveLength(2);
});

test("render coalesces same speakers up to five seconds and degrades malformed JSON to plain text", () => {
  const h = harness();
  h.source.add(1, { transcript: JSON.stringify([
    { text: "first", source: "mic", timestamp: 1 },
    { text: "second", source: "mic", timestamp: 6 },
    { text: "third", source: "mic", timestamp: 12 },
    { text: "mapped", source: "system", timestamp: 13, speaker: 1 },
    { text: "unmapped", source: "system", timestamp: 3601, speaker: 2 },
  ]) });
  h.source.db.run("INSERT INTO speaker_mappings VALUES (1, '1', 'Alice')");
  const note = h.read()?.notes[0];
  if (!note) throw new Error("Expected fixture note");
  const rendered = renderTranscript(note, "Self", "alpha");
  expect(rendered.body).toBe("[00:01] Self: first second\n\n[00:12] Self: third\n\n[00:13] Alice: mapped\n\n[01:00:01] Speaker 1: unmapped");
  expect(rendered.wordCount).toBe(5);
  expect(rendered.markdown).toContain("routed_project: alpha");
  expect(renderTranscript({ ...note, transcript: JSON.stringify([
    { text: "first", source: "mic", timestamp: 1_700_000_000_000 },
    { text: "second", source: "mic", timestamp: 1_700_000_005_000 },
    { text: "third", source: "mic", timestamp: 1_700_000_011_000 },
  ]) }, "Self", null).body).toBe("[00:00] Self: first second\n\n[00:11] Self: third");
  expect(renderTranscript({ ...note, transcript: "not JSON" }, "Self", null).body).toBe("not JSON");
});

test("re-sync replaces open tagged lines, preserves [x] and untagged lines, second run is byte-identical", () => {
  const todos = "# Tasks\r\n\r\n- [ ] Old task <!-- pa:n1 -->\r\n- [x] Keep done <!-- pa:n1 -->\r\n" +
    "- [ ] Human task  \r\n- [ ] Other note <!-- pa:n2 -->\r\n- [ ] Close this\r\n- [x] Already done\r\n";
  const timeline = "# Timeline\n\n<!-- pa:note:2 -->\n- Keep this\n<!-- /pa:note:2 -->\n";
  const update = { ...legacySynthesis, todo_adds: ["- [ ] New task", "Keep done", "#"],
    todo_completes: ["Close this", "Already done", "Unknown task"] };
  const first = applySynthesis(todos, timeline, 1, update);
  const second = applySynthesis(first.todos, first.timeline, 1, update);
  const newTaskMatch = /- \[ \] New task (<!-- pa id=[0-9a-f]{8} n=1 -->)/.exec(first.todos);
  expect(newTaskMatch).not.toBeNull();
  expect(first.todos).toBe(todos.replace("Old task <!-- pa:n1 -->", `New task ${newTaskMatch![1]}`).replace("- [ ] Close this", "- [x] Close this"));
  expect(first.note).toContain("| Complete | Already done | already_done |");
  expect(first.note).toContain("| Complete | Unknown task | unapplied |");
  expect(first.note).toContain("| Complete | Close this | applied |");
  expect(first.timeline).toContain(timeline);
  expect(second.todos).toBe(first.todos);
  expect(second.timeline).toBe(first.timeline);
});

test("ambiguous and overlapping todo operations stay idempotent", () => {
  const todos = "- [ ] Duplicate\n- [ ] Duplicate <!-- pa:n1 -->\n";
  const output = { ...legacySynthesis, todo_adds: ["Brand new"], todo_completes: ["Duplicate", "Brand new"] };
  const first = applySynthesis(todos, "", 1, output);
  expect(first.todos).toBe(todos);
  expect(applySynthesis(first.todos, first.timeline, 1, output).todos).toBe(todos);
});

test("appendGitExclude anchors and escapes a path once, rejects symlinked exclude files", () => {
  const root = temp();
  runGit(root, "init", "-q");
  const rel = "recordings [local]/raw";
  const file = join(root, rel, "sample.md");
  expect(() => assertRawPathGitSafe(file)).toThrow();
  appendGitExclude(root, rel);
  appendGitExclude(root, rel);
  const exclude = join(root, ".git", "info", "exclude");
  expect(readFileSync(exclude, "utf8").split("\n").filter((line) => line.startsWith("/recordings")))
    .toEqual(["/recordings \\[local\\]/raw/"]);
  expect(() => assertRawPathGitSafe(file)).not.toThrow();
  rmSync(exclude);
  const sentinel = join(root, "sentinel");
  writeFileSync(sentinel, "unchanged");
  symlinkSync(sentinel, exclude);
  expect(() => appendGitExclude(root, rel)).toThrow();
  expect(readFileSync(sentinel, "utf8")).toBe("unchanged");
});

test("global synthesis queue releases a failed job and runs the next in FIFO order", async () => {
  const queue = new SynthesisQueue();
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const first = queue.run(async () => {
    events.push("first-start");
    await gate.promise;
    events.push("first-end");
    throw new Error("fixture failure");
  });
  const second = queue.run(async () => { events.push("second"); });
  await Promise.resolve();
  expect(events).toEqual(["first-start"]);
  gate.resolve();
  await expect(first).rejects.toThrow("fixture failure");
  await second;
  expect(events).toEqual(["first-start", "first-end", "second"]);
});

function providerHarness(chain: ProviderId[] = ["google", "anthropic", "codex"]) {
  const root = temp();
  const fake = fakeCli(root);
  const db = openState(root);
  cleanups.push(() => db.close());
  const config: AppConfig = validateConfig({ version: 1, providers: { chain } });
  let time = 1000;
  const events: SseEvent[] = [];
  const providers = createProviderRunner({ config: () => config, db, now: () => time,
    cliPaths: { google: fake.cli, anthropic: fake.cli, codex: fake.cli },
    baseEnv: { PATH: process.env.PATH, TEST_SECRET: "synthetic" }, notify: (event) => events.push(event),
  });
  const health = (id: ProviderId) => db.query("SELECT * FROM provider_health WHERE provider_id = ?").get(id);
  return { fake, db, providers, health, events, advance: (delta: number) => { time += delta; } };
}

test("provider exact argv, empty cwd, stdin and allowlisted env for all three CLIs", async () => {
  const google = providerHarness(["google"]);
  google.fake.reply({ stdout: { response: JSON.stringify({ text: "clean" }) } });
  await expect(google.providers.complete("dictation_cleanup", "input", DictationCleanupSchema, 2000, "dictation"))
    .resolves.toMatchObject({ providerId: "google", data: { text: "clean" } });
  const googleCall = google.fake.calls()[0];
  expect(googleCall).toMatchObject({ prompt: "input", files: [], secret: null, suppress: "1" });
  expect(googleCall?.args).toEqual(["-p", "--model", "gemini-4-hydrogen-medium", "--output-format", "json", "--json-schema",
    expect.stringMatching(/schema\.json$/), "--mode", "plan", "--sandbox", "--disable-slash-commands", "--print-timeout", "2s"]);

  const claude = providerHarness();
  claude.fake.reply({ stdout: { result: '{"text":"clean"}' } });
  await expect(claude.providers.complete("classification", "input", DictationCleanupSchema, 2000, "meetings"))
    .resolves.toMatchObject({ providerId: "anthropic" });
  expect(claude.fake.calls()[0]?.args).toEqual(["-p", "--model", "claude-opus-5-5", "--tools", "", "--strict-mcp-config",
    "--setting-sources", "", "--settings", '{"disableAllHooks":true}', "--output-format", "json", "--json-schema",
    expect.stringContaining('"text"'), "--disable-slash-commands", "--no-session-persistence"]);
  expect(claude.fake.calls()[0]?.args[13]).not.toContain("$schema");

  const codex = providerHarness(["codex"]);
  codex.fake.reply({ outFile: { text: "clean" } });
  await expect(codex.providers.complete("dictation_cleanup", "input", DictationCleanupSchema, 2000, "dictation"))
    .resolves.toMatchObject({ providerId: "codex", data: { text: "clean" } });
  expect(codex.fake.calls()[0]?.args).toEqual(["exec", "-m", "gpt-6.2-sol", "-s", "read-only", "--ephemeral",
    "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "--output-schema", expect.stringMatching(/schema\.json$/),
    "-o", expect.stringMatching(/output\.json$/), "-"]);
});

test("provider classifies structured errors, avoids prose matching, and only falls over across calls", async () => {
  const h = providerHarness();
  const complete = () => h.providers.complete("dictation_cleanup", "", DictationCleanupSchema, 2000, "dictation");
  h.fake.reply({ stdout: "quota exceeded", exit: 1 });
  await expect(complete()).rejects.toMatchObject({ kind: "unavailable" });
  expect(h.fake.calls()).toHaveLength(1);
  expect(h.health("google")).toMatchObject({ last_error_kind: "unavailable", cooldown_until: 901_000 });
  h.fake.reply({ stderr: { error: { type: "overloaded_error" } }, exit: 1 });
  await expect(complete()).rejects.toMatchObject({ kind: "transient" });
  expect(h.health("anthropic")).toMatchObject({ last_error_kind: "transient", cooldown_until: 61_000 });
  await expect(h.providers.complete("synthesis", "", DictationCleanupSchema, 2000, "meetings")).rejects.toMatchObject({ kind: "cooldown" });
  expect(h.fake.calls()).toHaveLength(2);
  h.advance(60_000);
  h.fake.reply({ stdout: { result: { text: 1 } } });
  await expect(complete()).rejects.toMatchObject({ kind: "invalid_output" });
  expect(h.health("anthropic")).toMatchObject({ last_error_kind: "invalid_output", consecutive_failures: 2 });
  h.fake.reply({ stdout: { structured_output: { text: "good" } } });
  await expect(complete()).resolves.toMatchObject({ providerId: "anthropic" });
  expect(h.health("anthropic")).toMatchObject({ cooldown_until: null, consecutive_failures: 0, last_error_kind: null });
});

test("provider resolves a bare CLI and its interpreter through the search path at spawn time, and names a missing CLI", async () => {
  const root = temp();
  const fake = fakeCli(root);
  const userBin = root;
  const db = openState(root);
  cleanups.push(() => db.close());
  const config: AppConfig = validateConfig({ version: 1, providers: { chain: ["anthropic"] } });
  const basePath = "/usr/bin:/bin";
  let time = 1000;
  const runner = createProviderRunner({ config: () => config, db, now: () => time, baseEnv: { PATH: basePath },
    searchPath: () => `${basePath}:${userBin}` });
  const complete = () => runner.complete("classification", "", DictationCleanupSchema, 2000, "meetings");
  await expect(complete()).rejects.toMatchObject({ kind: "cli_missing", message: "claude not found on PATH" });
  expect(db.query("SELECT * FROM provider_health WHERE provider_id = 'anthropic'").get())
    .toMatchObject({ last_error_kind: "cli_missing", last_error_message: "claude not found on PATH" });
  time += config.providers.cooldown_sec * 1000;
  symlinkSync(process.execPath, join(userBin, "pa-test-bun"));
  const script = readFileSync(fake.cli, "utf8").replace(/^#!.*/, "#!/usr/bin/env pa-test-bun");
  writeFileSync(join(userBin, "claude"), script, { mode: 0o700 });
  fake.reply({ stdout: { structured_output: { text: "ok" } } });
  await expect(complete()).resolves.toMatchObject({ providerId: "anthropic", data: { text: "ok" } });
});

test("state migration keeps provider health rows and accepts cli_missing", () => {
  const root = temp();
  const legacy = new Database(join(root, "state.db"));
  for (const migration of MIGRATIONS.filter((m) => m.version <= 7)) legacy.exec(migration.sql);
  legacy.exec("PRAGMA user_version = 7");
  legacy.run("INSERT INTO provider_health (provider_id, consecutive_failures, last_error_kind, updated_at) VALUES ('google', 3, 'quota', 5)");
  expect(() => legacy.run("UPDATE provider_health SET last_error_kind = 'cli_missing'")).toThrow();
  legacy.close();
  const db = openState(root);
  cleanups.push(() => db.close());
  expect(db.query("SELECT * FROM provider_health").all()).toEqual([expect.objectContaining({ provider_id: "google", consecutive_failures: 3, last_error_kind: "quota" })]);
  db.run("UPDATE provider_health SET last_error_kind = 'cli_missing'");
});

test("provider deadline kills the child without a health update or fallback", async () => {
  const h = providerHarness();
  h.fake.reply({ pause: 4000 });
  await expect(h.providers.complete("dictation_cleanup", "", DictationCleanupSchema, 1000, "dictation"))
    .rejects.toMatchObject({ kind: "timeout" });
  expect(h.fake.calls()).toHaveLength(1);
  expect(h.health("google")).toBeNull();
  expect(h.events).toHaveLength(0);
});

test("provider_runs records every attempt with tokens, failures and timeouts but no content", async () => {
  const h = providerHarness(["anthropic"]);
  const runs = () => h.db.query("SELECT task, feature, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, status, error_kind FROM provider_runs ORDER BY id").all();
  h.fake.reply({ stdout: { structured_output: { text: "SECRET" }, usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 400 } } });
  await h.providers.complete("synthesis", "SECRET prompt", DictationCleanupSchema, 2000, "meetings");
  h.fake.reply({ stderr: { error: { type: "rate_limit_error" } }, exit: 1 });
  await expect(h.providers.complete("classification", "", DictationCleanupSchema, 2000, "meetings")).rejects.toMatchObject({ kind: "quota" });
  h.advance(10_000_000);
  h.fake.reply({ pause: 4000 });
  await expect(h.providers.complete("dictation_cleanup", "", DictationCleanupSchema, 500, "dictation")).rejects.toMatchObject({ kind: "timeout" });
  expect(runs()).toEqual([
    { task: "synthesis", feature: "meetings", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 12, output_tokens: 3, cache_read_tokens: 400, cache_write_tokens: 0, status: "ok", error_kind: null },
    { task: "classification", feature: "meetings", provider: "anthropic", model: "claude-opus-5-5", input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, status: "error", error_kind: "quota" },
    { task: "dictation_cleanup", feature: "dictation", provider: "anthropic", model: "claude-opus-5-5", input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, status: "timeout", error_kind: "timeout" },
  ]);
  const columns = h.db.query<{ name: string }, []>("PRAGMA table_info(provider_runs)").all().map((column) => column.name);
  expect(columns).toEqual(["id", "occurred_at", "task", "provider", "model", "duration_ms", "input_tokens", "output_tokens", "status", "error_kind", "feature", "cache_read_tokens", "cache_write_tokens"]);
  expect(JSON.stringify(h.db.query("SELECT * FROM provider_runs").all())).not.toContain("SECRET");
});

test.skipIf(process.platform !== "darwin")("headless entry locks state, seeds the fixture, and releases the lock on SIGTERM", async () => {
  const h = harness();
  h.source.add(1);
  const entry = join(import.meta.dir, "../src/main.ts");
  const env = { PATH: process.env.PATH, HOME: h.root, PA_CONFIG_DIR: join(h.root, "config"), PA_STATE_DIR: join(h.root, "state") };
  const child = Bun.spawn([process.execPath, entry], { env, stderr: "pipe", stdout: "ignore" });
  try {
    for (let i = 0; i < 100 && !h.state(1); i++) await Bun.sleep(20);
    expect(h.state(1)?.status).toBe("preexisting");
    const second = Bun.spawn([process.execPath, entry], { env, stderr: "pipe", stdout: "ignore" });
    const [stderr, code] = await Promise.all([new Response(second.stderr).text(), second.exited]);
    expect(code).toBe(0);
    expect(stderr).not.toContain("already_running");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const { tryAcquireLock, releaseLock } = await import("@pa/shared/lock");
    const lock = tryAcquireLock(join(h.root, "state", "backend.lock"));
    expect(lock).not.toBeNull();
    if (lock !== null) releaseLock(lock);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

describe("Slice 1 review regressions", () => {
  test("fenced Markdown examples are never edited", () => {
    const todos = "```md\n- [ ] Close this\n```\n";
    const timeline = "~~~\n<!-- pa:note:1 -->\n- Example\n<!-- /pa:note:1 -->\n~~~\n";
    const out = applySynthesis(todos, timeline, 1, { ...legacySynthesis, todo_adds: [], todo_completes: ["Close this"] });
    expect(out.todos).toBe(todos);
    expect(out.timeline.startsWith(timeline)).toBe(true);
    expect(out.timeline.match(/<!-- pa:note:1 -->/g)).toHaveLength(2);
    expect(out.note).toContain("| Complete | Close this | unapplied |");
  });

  test("an unclosed fence stops the apply instead of hiding PA's own lines", () => {
    expect(() => applySynthesis("- [ ] Task\n```\n", "", 1, legacySynthesis)).toThrow("unclosed code fence");
    expect(() => applySynthesis("", "~~~\n", 1, legacySynthesis)).toThrow("unclosed code fence");
  });

  test("disabling ingest stops queued work before any provider call", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    h.watcher.poll();
    writeFileSync(join(h.root, "config", "config.yaml"), stringify({ version: 1, roots: { privat: h.root }, openwhispr: { enabled: false } }));
    await h.settings.reload();
    await h.watcher.drain();
    expect(h.fake.calls()).toHaveLength(0);
    expect(h.state(1)?.status).toBe("active");
  });

  test("raw path is Git-safe only when its temp siblings are ignored too", () => {
    const root = temp();
    runGit(root, "init", "-q");
    writeFileSync(join(root, ".gitignore"), "*.md\n");
    const file = join(root, "raw", "sample.md");
    expect(() => assertRawPathGitSafe(file)).toThrow();
    ensureRawPathGitSafe(file);
    expect(() => assertRawPathGitSafe(file)).not.toThrow();
  });

  test("a save racing the final write is swapped back, never overwritten, and no temp is left", () => {
    const dir = temp();
    const path = join(dir, "todos.md");
    writeFileSync(path, "original", { mode: 0o644 });
    expect(() => atomicWrite(path, "ours", {
      validate: () => writeFileSync(path, "user edit"),
      expected: "original",
    })).toThrow(WriteConflictError);
    expect(readFileSync(path, "utf8")).toBe("user edit");
    const fresh = join(dir, "new.md");
    expect(() => atomicWrite(fresh, "ours", { validate: () => writeFileSync(fresh, "user file"), expected: null }))
      .toThrow(WriteConflictError);
    expect(readFileSync(fresh, "utf8")).toBe("user file");
    rmSync(fresh);
    atomicWrite(path, "ours");
    expect(statSync(path).mode & 0o777).toBe(0o644);
    expect(Bun.spawnSync(["ls", "-A", dir]).stdout.toString().trim()).toBe("todos.md");
  });

  test("unknown microphone status defers synthesis", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1, { folder: 2 });
    h.fake.reply({ auto: true, classification, synthesis });
    h.mic(null);
    await h.poll();
    h.advance(10_000);
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    expect(h.fake.calls()).toHaveLength(0);
    h.mic(false);
    await h.poll();
    expect(h.state(1)?.status).toBe("done");
  });

  test("a crashed apply replays the saved synthesis instead of asking the model again", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1, { folder: 2 });
    await h.poll();
    const sha = h.state(1)?.transcript_sha256 ?? "";
    setKv(h.db, "openwhispr_synthesis:1", JSON.stringify({ sha, routeId: "beta", output: { ...legacySynthesis, todo_adds: ["Wrong project"] } }));
    h.fake.reply({ exit: 1, stdout: "" });
    h.advance(10_000);
    await h.poll();
    expect(h.fake.calls()).toHaveLength(1);
    setKv(h.db, "openwhispr_synthesis:1", JSON.stringify({ sha, routeId: "alpha", output: { ...legacySynthesis, todo_adds: ["Replayed task"] } }));
    h.advance(1_000_000);
    await h.poll();
    expect(h.state(1)?.status).toBe("done");
    expect(h.fake.calls()).toHaveLength(1);
    expect(readFileSync(join(h.project, ".todos", "README.md"), "utf8")).toContain("Replayed task");
    expect(getKv(h.db, "openwhispr_synthesis:1")).toBeNull();
  });

  test("an old meeting filed under an id other than today's slug resyncs into the same project and replays its saved synthesis", async () => {
    const h = harness();
    const project = discoverProject(h);
    runGit(project, "init", "-q");
    await h.poll();
    h.source.add(1);
    await h.poll();
    const sha = h.state(1)?.transcript_sha256 ?? "";
    h.db.run("UPDATE note_sync_state SET status = 'done', routed_project_id = 'fresh-old', routed_root = ? WHERE note_id = 1", [realpathSync(project)]);
    setKv(h.db, "openwhispr_synthesis:1", JSON.stringify({ sha, routeId: "fresh-old", output: { ...legacySynthesis, todo_adds: ["Replayed task"] } }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: true })).processed).toEqual([1]);
    expect(h.fake.calls()).toHaveLength(0);
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "fresh-old" });
    expect(readFileSync(join(project, ".personal-assistant", "todos.md"), "utf8")).toContain("Replayed task");
    expect(h.watcher.projects().find(({ root }) => root === realpathSync(project))?.route.id).toBe("fresh-old");
  });

  test("resyncing after a project id migration hits the replay entry keyed by the historical alias id", async () => {
    const h = harness();
    const project = discoverProject(h);
    runGit(project, "init", "-q");
    await h.poll();
    // Seed the registry first so `fresh` is the canonical primary id.
    expect(h.watcher.projects().find(({ root }) => root === realpathSync(project))?.route.id).toBe("fresh");
    h.db.run("INSERT INTO project_alias (id, root, root_key, project_id) VALUES ('fresh-legacy', ?, ?, 'fresh')",
      [realpathSync(project), realpathSync(project).toLowerCase()]);
    h.source.add(1);
    await h.poll();
    const sha = h.state(1)?.transcript_sha256 ?? "";
    h.db.run("UPDATE note_sync_state SET status = 'done', routed_project_id = 'fresh-legacy', routed_root = ? WHERE note_id = 1", [realpathSync(project)]);
    setKv(h.db, "openwhispr_synthesis:1", JSON.stringify({ sha, routeId: "fresh-legacy", output: { ...legacySynthesis, todo_adds: ["Alias replayed task"] } }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: true })).processed).toEqual([1]);
    expect(h.fake.calls()).toHaveLength(0);
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "fresh" });
    expect(readFileSync(join(project, ".personal-assistant", "todos.md"), "utf8")).toContain("Alias replayed task");
  });

  test("scaffoldProject avoids reserved ids from project_alias", async () => {
    const h = harness();
    h.watcher.projects();
    h.db.run("INSERT INTO project_alias (id, root, root_key, project_id) VALUES ('planning', ?, ?, 'alpha')",
      [realpathSync(h.project), realpathSync(h.project).toLowerCase()]);
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.05, suggested_new_folder_slug: "planning" }, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "planning-2" });
  });

  test("attach keeps the triage item and staged copy when the OpenWhispr note is gone", async () => {
    const h = harness();
    await h.poll();
    h.source.add(1);
    h.fake.reply({ auto: true, classification, synthesis });
    await h.poll();
    h.advance(10_000);
    await h.poll();
    const item = h.triage(1);
    if (!item) throw new Error("Expected a staged item");
    h.source.db.run("UPDATE notes SET deleted_at = 'gone' WHERE id = 1");
    await expect(applyTriage({ watcher: h.watcher, settings: h.settings, id: item.id,
      input: { action: "attach", project_id: "alpha" } })).rejects.toThrow();
    expect(h.triage(1)?.id).toBe(item.id);
    expect(existsSync(item.staged_path)).toBe(true);
  });

  test("settings reload picks up disk edits, keeps the last valid pair, and route saves merge disk edits", async () => {
    const h = harness();
    const configPath = join(h.root, "config", "config.yaml");
    const routesPath = join(h.root, "config", "routes.yaml");
    writeFileSync(configPath, stringify({ version: 1, roots: { privat: h.root }, openwhispr: { enabled: false } }));
    await h.settings.reload();
    expect(h.settings.get().config.openwhispr.enabled).toBe(false);
    writeFileSync(configPath, "version: [");
    await h.settings.reload();
    expect(h.settings.get().config.openwhispr.enabled).toBe(false);
    writeFileSync(configPath, stringify({ version: 1, roots: { privat: h.root } }));
    writeFileSync(routesPath, stringify({ version: 1, routes: [{ id: "gamma", root_path: join(h.root, "gamma") }] }));
    await h.settings.updateRoutes((validate) => {
      const current = h.settings.get().routes;
      return validate({ ...current, routes: [...current.routes, { id: "delta", root_path: join(h.root, "delta") }] });
    });
    expect(h.settings.get().routes.routes.map(({ id }) => id)).toEqual(["gamma", "delta"]);
    writeFileSync(routesPath, "routes: [");
    await expect(h.settings.updateRoutes((validate) => validate(h.settings.get().routes))).rejects.toThrow();
    expect(readFileSync(routesPath, "utf8")).toBe("routes: [");
  });
});

describe("PA ingest contract for app meeting sessions", () => {
  const sessions = (h: ReturnType<typeof harness>) => {
    h.source.db.exec(`CREATE TABLE meeting_sessions (id TEXT PRIMARY KEY, note_id INTEGER, state TEXT, base_transcript_json TEXT,
      published_rev INTEGER, published_at TEXT, created_at TEXT)`);
    return (id: string, noteId: number, state: string, rev: number | null) => h.source.db.run(`INSERT INTO meeting_sessions
      (id, note_id, state, published_rev, created_at) VALUES (?, ?, ?, ?, '2026-01-01') ON CONFLICT(id) DO UPDATE SET
      state = excluded.state, published_rev = excluded.published_rev`, [id, noteId, state, rev]);
  };

  test("session notes are never seeded preexisting and wait until every session is finalized", async () => {
    const h = harness();
    const session = sessions(h);
    h.source.add(1, { folder: 2 });
    h.source.add(2, { folder: 2 });
    session("s1", 1, "draining", 0);
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    expect(h.state(2)?.status).toBe("preexisting");
    h.advance(11_000);
    await h.poll();
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).skipped).toEqual([1]);
    expect(await h.watcher.retry(1)).toBe("active");
    session("s1", 1, "finalized", 1);
    session("s2", 1, "recording", null);
    await h.poll();
    expect(h.fake.calls()).toHaveLength(0);
    session("s2", 1, "finalized", 2);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "done", applied_rev: 2 });
    expect(h.fake.calls()).toHaveLength(1);
  });

  test("a higher published_rev re-activates a done note and re-synthesizes it", async () => {
    const h = harness();
    const session = sessions(h);
    h.source.add(1, { folder: 2 });
    session("s1", 1, "finalized", 1);
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await h.poll();
    h.advance(11_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "done", applied_rev: 1 });
    await h.poll();
    expect(h.state(1)?.status).toBe("done");
    session("s1", 1, "finalized", 2);
    h.source.change(1, "republished meeting words");
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    h.advance(11_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "done", applied_rev: 2 });
    expect(h.fake.calls()).toHaveLength(2);
  });

  test("a higher published_rev re-activates a failed note once; the same failed revision never loops", async () => {
    const h = harness({ max_attempts: 1 });
    const session = sessions(h);
    h.source.add(1, { folder: 2 });
    session("s1", 1, "finalized", 1);
    h.fake.reply({ stdout: { is_error: true, result: "invalid" }, exit: 1 });
    await h.poll();
    h.advance(11_000);
    await h.poll();
    expect(h.state(1)?.status).toBe("failed");
    h.advance(1_000_000);
    await h.poll();
    expect(h.state(1)?.status).toBe("failed");
    expect(h.fake.calls()).toHaveLength(1);
    expect(await h.watcher.retry(1)).toBe("failed");
    expect(h.fake.calls()).toHaveLength(2);
    session("s1", 1, "finalized", 2);
    h.source.change(1, "corrected meeting words");
    h.fake.reply({ stdout: { structured_output: synthesis } });
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    h.advance(11_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "done", applied_rev: 2 });
  });

  test("a republish refused under a pending new-project review stays retryable", async () => {
    const h = harness({ max_attempts: 1 });
    const session = sessions(h);
    h.source.add(1);
    session("s1", 1, "finalized", 1);
    h.fake.reply({ auto: true, classification: { ...classification, confidence: 0.05 }, synthesis });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    expect(h.state(1)).toMatchObject({ status: "done", routed_project_id: "planning", applied_rev: 1 });
    h.fake.reply({ exit: 1, stdout: "" });
    session("s1", 1, "finalized", 2);
    h.source.change(1, "republished meeting words");
    await h.poll();
    h.advance(11_000);
    await h.poll();
    expect(h.state(1)).toMatchObject({ status: "failed", applied_rev: 1 });
    expect(h.triage(1)).toMatchObject({ kind: "review_new_project" });
  });

  test("a session reopened during synthesis keeps the note active instead of committing", async () => {
    const h = harness();
    const session = sessions(h);
    h.source.add(1, { folder: 2 });
    session("s1", 1, "finalized", 1);
    await h.poll();
    h.advance(11_000);
    h.fake.reply({ stdout: { structured_output: synthesis }, updateDb: h.dbPath,
      updateSql: "INSERT INTO meeting_sessions (id, note_id, state, created_at) VALUES ('s2', 1, 'recording', '2026-01-01')" });
    await h.poll();
    expect(h.fake.calls()).toHaveLength(1);
    expect(h.state(1)).toMatchObject({ status: "active", applied_rev: null });
    expect(existsSync(join(h.project, ".meetings"))).toBe(false);
  });

  test("a fresh heartbeat replaces mic-in-use for the app's own bundle; the cache alone never defers", async () => {
    const h = harness();
    const own = "com.personalassistant.openwhispr";
    await h.poll();
    h.source.add(1, { folder: 2, transcript: "fresh meeting words" });
    h.fake.reply({ stdout: { structured_output: synthesis } });
    h.mic([own]);
    await h.poll();
    h.advance(11_000);
    const beat = (meeting: RecordingHeartbeat["meeting"], age = 0): RecordingHeartbeat =>
      ({ meeting, rollingCache: { running: true }, bundleId: own, pid: 1, updatedAt: h.now() - age });
    h.heartbeat(beat(null, 31_000));
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    h.heartbeat(beat({ noteId: 9, sessionId: "s9", state: "recording" }));
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    h.mic([own, "com.gizmolabs.openwhispr"]);
    h.heartbeat(beat(null));
    await h.poll();
    expect(h.state(1)?.status).toBe("active");
    h.mic([own]);
    await h.poll();
    expect(h.state(1)?.status).toBe("done");
  });
});

test("render keeps stereo mic speakers apart and labels them from note.speakers", () => {
  const h = harness();
  h.source.add(1, { transcript: JSON.stringify([
    { text: "left one", source: "mic", timestamp: 1, speaker: "mic-L" },
    { text: "right one", source: "mic", timestamp: 2, speaker: "mic-R" },
    { text: "left two", source: "mic", timestamp: 3, speaker: "mic-L" },
    { text: "right two", source: "mic", timestamp: 4, speaker: "mic-R" },
    { text: "self", source: "mic", timestamp: 5 },
    { text: "self again", source: "mic", timestamp: 6 },
  ]) });
  h.source.db.run("INSERT INTO speaker_mappings VALUES (1, 'mic-R', 'Bea')");
  const note = h.read()?.notes[0];
  if (!note) throw new Error("Expected fixture note");
  const rendered = renderTranscript(note, "Self", null);
  expect(rendered.body).toBe("[00:01] Mic L: left one\n\n[00:02] Bea: right one\n\n[00:03] Mic L: left two\n\n[00:04] Bea: right two\n\n[00:05] Self: self self again");
  expect(rendered.markdown).toContain("- Mic L");
});
