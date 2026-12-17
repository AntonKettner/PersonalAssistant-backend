import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { getIndexedItem, listOwnedItemsForSource } from "../src/core/activityIndex";
import { LogItemSchema, readProjectLog } from "../src/core/activityLog";
import { MeetingExtractionSchema, type ExtractedMeetingItem, type MeetingExtraction } from "../src/core/extractMeetings";
import { PA_DIR } from "../src/core/fileMap";
import { createProviderRunner, providerSchemaJson, type Complete } from "../src/core/providers";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { createOpenWhisprReader } from "../src/ingest/openwhispr/db";
import { MeetingReplayOutputSchema } from "../src/ingest/openwhispr/executor";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { markerWaitOn } from "../src/core/markers";
import { parseTodoLines } from "../src/todos/parser";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function tempDir(prefix = "pa-c5-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runGit(dir: string, ...args: string[]) {
  const res = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (!res.success) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
}

function mItem(partial: Partial<ExtractedMeetingItem> & Pick<ExtractedMeetingItem, "kind" | "quote">): ExtractedMeetingItem {
  return {
    ref: null,
    id: null,
    file: null,
    heading: null,
    text: null,
    status: null,
    requester: null,
    owner: null,
    due: null,
    responsibility: null,
    timing: null,
    waiting_for_user: null,
    category: null,
    wish_ids: null,
    coverage: null,
    date: null,
    event: null,
    ...partial,
  };
}

test("pre-upgrade replay output and to-do activity remain readable", () => {
  const { responsibility: _responsibility, timing: _timing, category: _category, waiting_for_user: _waiting, ...legacy } = mItem({
    kind: "todo.add", quote: "prepare the checklist", text: "Prepare the checklist",
  });
  const cached = { summary_md: "A checklist is needed.", items: [legacy] };
  expect(MeetingExtractionSchema.safeParse(cached).success).toBe(false);
  expect(MeetingReplayOutputSchema.parse(cached)).toEqual({
    ...cached, items: [{ ...legacy, responsibility: null, timing: null, category: null, waiting_for_user: null }],
  });
  const logItem = { kind: "todo.add", id: "task0001", file: "todos.md", text: "Prepare the checklist" } as const;
  expect(LogItemSchema.parse(logItem)).toEqual(logItem);
});

test("the extraction provider schema closes root and nested objects", () => {
  const json = providerSchemaJson(MeetingExtractionSchema);
  expect(json.match(/"additionalProperties":false/g)).toHaveLength(2);
  expect(json).not.toContain('"$schema"');
});

test("meeting fields distinguish my approval from an external dependency", async () => {
  const h = makeHarness();
  const mine = "The launch needs your approval by Friday";
  const theirs = "Finance must send the figures";
  const wish = "We need your decision on the dashboard by tomorrow";
  h.addNote(41, { title: "Launch", transcript: [mine, theirs, wish].join("\n") });
  h.setHandler((): MeetingExtraction => ({ summary_md: "Launch decisions", items: [
    mItem({ kind: "todo.add", quote: mine, text: "Approve launch", responsibility: "mine", category: "infra", waiting_for_user: "approval", due: "Friday" }),
    mItem({ kind: "todo.add", quote: theirs, text: "Send figures", responsibility: "waiting_on", category: "people", waiting_for_user: "input" }),
    mItem({ kind: "wish.add", quote: wish, text: "Choose dashboard", category: "app", waiting_for_user: "decision", due: "tomorrow" }),
  ] }));
  expect((await h.watcher.sync({ dryRun: false, noteId: 41, forceResync: false })).processed).toEqual([41]);
  const tasks = parseTodoLines(readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8")).tasks;
  expect(tasks.map(t => t.marker?.extraTokens)).toEqual([["waiting=auto", "cat=infra"], ["waitOn=?", "cat=people"]]);
  expect(readFileSync(join(h.alphaRoot, PA_DIR, "wishes.md"), "utf8")).toMatch(/Choose dashboard by 2026-12-02.*waiting=auto cat=app/);
});

test("meeting sync writes responsibility and timing to the to-do and activity log", async () => {
  const h = makeHarness();
  const mine = "Run the smoke test once the build finishes";
  const waiting = "The release team will send the sign-off tomorrow";
  const alreadyTagged = "Waiting on the reviewer by Friday";
  const unassigned = "Wait for the acknowledgment";
  const unnamed = "Waiting on the final sign-off";
  const dated = "Send a new invite for the weekly on Monday at 13:30";
  const triggered = "Send the contract by Friday once approval arrives";
  const speaker = "Can you review the open PRs this week";
  h.addNote(41, { title: "Release planning", transcript: [mine, waiting, alreadyTagged, unassigned, unnamed, dated, triggered, speaker].join("\n") });
  let prompt = "";
  h.setHandler((_task, text): MeetingExtraction => {
    prompt = text;
    return { summary_md: "Release follow-up", items: [
      mItem({ kind: "todo.add", quote: mine, text: "Run the smoke test", responsibility: "mine", timing: "once the build\nfinishes" }),
      mItem({ kind: "todo.add", quote: waiting, text: "Send the sign-off", owner: "release team", responsibility: "waiting_on", due: "tomorrow", timing: "Tomorrow" }),
      mItem({ kind: "todo.add", quote: alreadyTagged, text: alreadyTagged, owner: "reviewer", responsibility: "waiting_on", due: "friday", timing: "Friday" }),
      mItem({ kind: "todo.add", quote: unassigned, text: unassigned, responsibility: "waiting_on", timing: "today 13:30" }),
      mItem({ kind: "todo.add", quote: unnamed, text: unnamed, owner: "release team", responsibility: "waiting_on",
        timing: "after [stage 2] <!-- next build" }),
      mItem({ kind: "todo.add", quote: dated, text: dated, responsibility: "mine", due: "2026-12-21", timing: "today" }),
      mItem({ kind: "todo.add", quote: triggered, text: "Send the contract", responsibility: "mine", due: "by Friday", timing: "once approval arrives" }),
      mItem({ kind: "todo.add", quote: speaker, text: "Team Lead (Speaker 1): review the open PRs", owner: "Team Lead (Speaker 1)", responsibility: "waiting_on" }),
      mItem({ kind: "todo.add", quote: speaker, text: "IT-related access review", owner: " IT ", responsibility: "waiting_on" }),
    ] };
  });
  expect((await h.watcher.sync({ dryRun: false, noteId: 41, forceResync: false })).processed).toEqual([41]);
  for (const instruction of ["`mine`", "`waiting_on`", "`now`", "`today 13:30`", "No duplicates", "No false done", "Verbatim quote", "**Placement**", "## Unsorted"]) {
    expect(prompt).toContain(instruction);
  }
  const tasks = parseTodoLines(readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8")).tasks;
  expect(tasks.map(({ text, marker }) => [text, marker?.noteId, markerWaitOn(marker)])).toEqual([
    ["Run the smoke test, once the build finishes", 41, undefined],
    ["Send the sign-off by 2026-12-02", 41, "release team"],
    ["Waiting on the reviewer by 2026-12-04", 41, "reviewer"],
    ["Wait for the acknowledgment, today 13:30", 41, ""],
    ["Waiting on the final sign-off, after (stage 2) next build", 41, "release team"],
    [`${dated} by 2026-12-21`, 41, undefined],
    ["Send the contract by 2026-12-04, once approval arrives", 41, undefined],
    ["Review the open PRs", 41, "Team Lead"],
    ["IT-related access review", 41, "IT"],
  ]);
  const stored = readProjectLog(h.alphaRoot, [h.root]).find(({ event }) => event.type === "stored")?.event;
  expect(stored?.type === "stored" ? stored.items : []).toMatchObject([
    { kind: "todo.add", responsibility: "mine", timing: "once the build finishes" },
    { kind: "todo.add", responsibility: "waiting_on", timing: "Tomorrow" },
    { kind: "todo.add", responsibility: "waiting_on", timing: "Friday" },
    { kind: "todo.add", responsibility: "waiting_on", timing: "today 13:30" },
    { kind: "todo.add", responsibility: "waiting_on", timing: "after (stage 2) next build" },
    { kind: "todo.add", responsibility: "mine", due: "2026-12-21", timing: "today" },
    { kind: "todo.add", responsibility: "mine", due: "by Friday", timing: "once approval arrives" },
    { kind: "todo.add", responsibility: "waiting_on", owner: "Team Lead", waitingOn: "Team Lead" },
    { kind: "todo.add", responsibility: "waiting_on", waitingOn: "IT" },
  ]);
});

// Only tests that assert Git behavior pass `git: true`; every write into a Git repo costs several git spawns.
function makeHarness(options?: {
  dailyCap?: number;
  handler?: (task: string, prompt: string) => unknown;
  beforeInit?: (alphaRoot: string) => void;
  git?: boolean;
}) {
  const root = tempDir();
  const stateDir = join(root, "state");
  const configDir = join(root, "config");
  const alphaRoot = join(root, "alpha");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(alphaRoot, { recursive: true });
  if (options?.git) runGit(alphaRoot, "init", "-q");
  options?.beforeInit?.(alphaRoot);

  const dbPath = join(root, "openwhispr.db");
  const srcDb = new Database(dbPath);
  cleanups.push(() => srcDb.close());
  srcDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT, space_id INTEGER, account_id TEXT, deleted_at TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, content TEXT, enhanced_content TEXT, transcript TEXT,
      note_type TEXT, folder_id INTEGER, space_id INTEGER, account_id TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE speaker_mappings (note_id INTEGER, speaker_id TEXT, display_name TEXT);
    INSERT INTO folders VALUES (1, 'Meetings', 10, 'a', NULL), (2, 'Alpha', 10, 'a', NULL);
  `);

  const addNote = (id: number, opts: {
    title: string;
    transcript: string;
    createdAt?: string;
    folder?: number;
    content?: string;
  }) => {
    const createdAt = opts.createdAt ?? "2026-12-01T10:00:00.000Z";
    srcDb.run(
      "INSERT INTO notes VALUES (?, ?, ?, '', ?, 'meeting', ?, 10, 'a', ?, ?, NULL)",
      [id, opts.title, opts.content ?? "", opts.transcript, opts.folder ?? 2, createdAt, createdAt],
    );
  };
  const updateTranscript = (id: number, transcript: string) => {
    srcDb.run("UPDATE notes SET transcript = ? WHERE id = ?", [transcript, id]);
  };

  writeFileSync(
    join(configDir, "config.yaml"),
    stringify({
      version: 1,
      roots: { privat: root },
      threads: { t3_state_db: join(root, "t3.db") },
      openwhispr: { enabled: true, db_path: dbPath, account_id: "a", space_id: 10, quiet_window_sec: 10, min_words: 2 },
    }),
  );
  writeFileSync(
    join(configDir, "routes.yaml"),
    stringify({
      version: 1,
      routes: [
        { id: "alpha", name: "Alpha", root_path: alphaRoot, openwhispr_folders: ["Alpha"] },
      ],
    }),
  );

  const settings = loadSettings({ configDir, stateDir, homeDir: root });
  const db = openState(stateDir);
  cleanups.push(() => db.close());

  let time = Date.parse("2026-12-01T12:00:00.000Z");
  const now = () => time;
  const calls: { task: string; prompt: string; feature: string }[] = [];
  let currentHandler = options?.handler ?? (() => ({ summary_md: "## Summary\nDefault", items: [] }));

  const complete: Complete = async (task, prompt, schema, _deadlineMs, feature) => {
    calls.push({ task, prompt, feature });
    const raw = await currentHandler(task, prompt);
    return { data: schema.parse(raw), providerId: "anthropic", model: "claude-opus-5-5" };
  };

  const providers = {
    complete,
    previewComplete: complete,
    untrustedReadyAt: () => 0,
  };
  const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => settings.get().routes.routes });
  const watcher = createOpenWhisprWatcher({
    db,
    settings,
    read,
    providers,
    stateDir,
    homeDir: root,
    now,
    dailyCap: options?.dailyCap,
    micInUse: async () => [],
    heartbeat: () => null,
  });

  return {
    root,
    stateDir,
    configDir,
    alphaRoot,
    db,
    srcDb,
    settings,
    watcher,
    calls,
    addNote,
    updateTranscript,
    setHandler: (fn: (task: string, prompt: string) => unknown) => {
      currentHandler = fn;
    },
    advance: (ms: number) => {
      time += ms;
    },
    now,
  };
}

describe("C5: Meetings through the new extraction (meeting wishes)", () => {
  test("hand-labelled meetings: Meeting 1 creates to-dos, wishes (pa-meeting link), and progress; Meeting 2 completes Meeting 1's to-do and wish", async () => {
    const h = makeHarness({
      beforeInit: (alphaRoot) => {
        mkdirSync(join(alphaRoot, ".todos"), { recursive: true });
        writeFileSync(join(alphaRoot, ".todos", "README.md"), "# Tasks\n\n## Backend\n\n");
        mkdirSync(join(alphaRoot, ".chat-wishes"), { recursive: true });
        writeFileSync(join(alphaRoot, ".chat-wishes", "wishes.md"), "# Wishes\n\n## Settings\n\n");
      },
    });

    h.addNote(1, {
      title: "Sprint Kickoff",
      createdAt: "2026-12-01T10:00:00.000Z",
      transcript: [
        "Alice: We decided to stay on SQLite for v1.",
        "Bob: I will migrate the billing table by Friday.",
        "Dana: We really need a dark mode toggle in the settings page.",
      ].join("\n"),
    });

    h.setHandler((_task, _prompt): MeetingExtraction => ({
      summary_md: [
        "## Overview",
        "Sprint kickoff aligning on storage, billing migration, and UI settings.",
        "",
        "## Decisions",
        "- Stay on SQLite for v1.",
        "",
        "## Action Items",
        "- Bob to migrate the billing table by Friday.",
      ].join("\n"),
      items: [
        mItem({
          kind: "todo.add",
          heading: "Backend",
          text: "Migrate the billing table",
          owner: "Bob",
          due: "Friday",
          quote: "migrate the billing table by Friday",
        }),
        mItem({
          kind: "wish.add",
          heading: "Settings",
          text: "Dark mode toggle in settings page",
          requester: "Dana",
          status: "open",
          quote: "need a dark mode toggle in the settings page",
        }),
        mItem({
          kind: "progress.add",
          date: "2026-12-01",
          event: "Decided to stay on SQLite for v1",
          quote: "decided to stay on SQLite for v1",
        }),
      ],
    }));

    const r1 = await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false });
    expect(r1.processed).toEqual([1]);

    const todosAfter1 = readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8");
    const parsedTodos1 = parseTodoLines(todosAfter1).tasks;
    expect(parsedTodos1).toHaveLength(1);
    expect(parsedTodos1[0]!.text).toBe("Migrate the billing table (Bob) by 2026-12-04");
    expect(parsedTodos1[0]!.done).toBe(false);
    expect(parsedTodos1[0]!.marker?.noteId).toBe(1);
    const todoId = parsedTodos1[0]!.marker!.id!;

    const wishesAfter1 = readFileSync(join(h.alphaRoot, ".chat-wishes", "wishes.md"), "utf8");
    const parsedWishes1 = parseWishes(wishesAfter1);
    expect(parsedWishes1.sections[0]?.wishes).toHaveLength(1);
    const wish1 = parsedWishes1.sections[0]!.wishes[0]!;
    expect(wish1.status).toBe("open");
    expect(wish1.source).toBeNull();
    expect(wishesAfter1).not.toContain("pa-meeting://1");
    expect(wishesAfter1).toMatch(new RegExp(`<!-- pa id=${wish1.id} n=1 -->`));
    const wishId = wish1.id;

    const note1 = readFileSync(join(h.alphaRoot, ".meetings", "openwhispr-1.md"), "utf8");
    expect(note1).toContain("## Overview");
    expect(note1).toContain("| Add | Migrate the billing table (Bob) by 2026-12-04 | applied |");
    expect(note1).toContain("| Wish | Dark mode toggle in settings page | applied |");
    expect(note1).toContain("| Timeline | 2026-12-01 — Decided to stay on SQLite for v1 | applied |");

    // Meeting 2: completes Meeting 1's to-do and wish by ID from the digest, adds a local-ref wish + detail.
    h.addNote(2, {
      title: "Sprint Follow-up",
      createdAt: "2026-12-03T10:00:00.000Z",
      transcript: [
        "Bob: I finished migrating the billing table yesterday.",
        "Dana: The dark mode toggle is shipped and looks great, verified on macOS.",
        "Alice: Also let's add CSV export with UTF-8 BOM for Excel users.",
      ].join("\n"),
    });

    let meeting2Prompt = "";
    h.setHandler((_task, prompt): MeetingExtraction => {
      meeting2Prompt = prompt;
      return {
        summary_md: "## Overview\nBilling migration and dark mode shipped; requested CSV export.",
        items: [
          mItem({
            kind: "todo.done",
            id: todoId,
            quote: "finished migrating the billing table",
          }),
          mItem({
            kind: "wish.status",
            id: wishId,
            status: "done",
            quote: "dark mode toggle is shipped",
          }),
          mItem({
            kind: "wish.detail",
            id: wishId,
            text: "Verified on macOS",
            quote: "verified on macOS",
          }),
          mItem({
            kind: "wish.add",
            ref: "n1",
            heading: null,
            text: "CSV export for reports",
            requester: "Alice",
            status: "open",
            quote: "add CSV export",
          }),
          mItem({
            kind: "wish.detail",
            id: "n1",
            text: "Include UTF-8 BOM for Excel users",
            quote: "UTF-8 BOM for Excel users",
          }),
        ],
      };
    });

    const r2 = await h.watcher.sync({ dryRun: false, noteId: 2, forceResync: false });
    expect(r2.processed).toEqual([2]);

    // Verify Meeting 2's prompt digest included Meeting 1's to-do ID, wish ID, and recent timeline.
    expect(meeting2Prompt).toContain(`[${todoId}]`);
    expect(meeting2Prompt).toContain(`[${wishId}]`);
    expect(meeting2Prompt).toContain("Decided to stay on SQLite for v1");

    const todosAfter2 = readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8");
    const parsedTodos2 = parseTodoLines(todosAfter2).tasks;
    expect(parsedTodos2).toHaveLength(1);
    expect(parsedTodos2[0]!.done).toBe(true);
    expect(parsedTodos2[0]!.marker?.id).toBe(todoId);

    const wishesAfter2 = readFileSync(join(h.alphaRoot, ".chat-wishes", "wishes.md"), "utf8");
    const parsedWishes2 = parseWishes(wishesAfter2);
    const allWishes2 = parsedWishes2.sections.flatMap((s) => s.wishes);
    const updatedWish1 = allWishes2.find((w) => w.id === wishId);
    expect(updatedWish1?.status).toBe("done");
    expect(updatedWish1?.detailMd).toContain("Verified on macOS");
    const csvWish = allWishes2.find((w) => w.textMd.includes("CSV export"));
    expect(csvWish?.source).toBeNull();
    expect(wishesAfter2).toMatch(new RegExp(`CSV export[^\n]*<!-- pa id=${csvWish?.id} n=2 -->`));
    expect(csvWish?.detailMd).toContain("Include UTF-8 BOM for Excel users");
  }, 15_000);

  test("quote check rejects hallucinated items and ordering check drops status changes older than last status", async () => {
    const h = makeHarness({
      beforeInit: (alphaRoot) => {
        mkdirSync(join(alphaRoot, ".todos"), { recursive: true });
        writeFileSync(join(alphaRoot, ".todos", "README.md"), "# Tasks\n\n- [ ] Ship v2 <!-- pa id=aaaa1111 -->\n");
        mkdirSync(join(alphaRoot, ".chat-wishes"), { recursive: true });
        writeFileSync(join(alphaRoot, ".chat-wishes", "wishes.md"), "# Wishes\n\n- ⬜ Fast search <!-- pa id=bbbb2222 -->\n");
      },
    });

    // Newer meeting (Dec 5) completes the task.
    h.addNote(10, {
      title: "Release Review",
      createdAt: "2026-12-05T10:00:00.000Z",
      transcript: "We shipped v2 today.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nShipped v2.",
      items: [
        mItem({ kind: "todo.done", id: "aaaa1111", quote: "shipped v2 today" }),
        mItem({ kind: "todo.add", text: "Hallucinated task", quote: "this quote does not exist in transcript" }),
      ],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 10, forceResync: false })).processed).toEqual([10]);
    const todos10 = readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8");
    expect(todos10).toContain("- [x] Ship v2 <!-- pa id=aaaa1111 -->");
    expect(todos10).not.toContain("Hallucinated task");
    const note10 = readFileSync(join(h.alphaRoot, ".meetings", "openwhispr-10.md"), "utf8");
    expect(note10).toContain("| Add | Hallucinated task | skipped (quote_not_found) |");

    // Older meeting (Dec 1) tries to change wish status on a wish whose last status change is Dec 5 -> rejected.
    h.addNote(11, {
      title: "Newer Wish Update",
      createdAt: "2026-12-05T15:00:00.000Z",
      transcript: "Fast search is now done.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nFast search done.",
      items: [mItem({ kind: "wish.status", id: "bbbb2222", status: "done", quote: "Fast search is now done" })],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 11, forceResync: false })).processed).toEqual([11]);

    h.addNote(12, {
      title: "Older Backfilled Meeting",
      createdAt: "2026-12-01T08:00:00.000Z",
      transcript: "Fast search is partly working.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nOld meeting.",
      items: [mItem({ kind: "wish.status", id: "bbbb2222", status: "partly", quote: "Fast search is partly working" })],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 12, forceResync: false })).processed).toEqual([12]);
    const wishesAfter12 = parseWishes(readFileSync(join(h.alphaRoot, ".chat-wishes", "wishes.md"), "utf8"));
    expect(wishesAfter12.sections[0]!.wishes[0]!.status).toBe("done");
    const note12 = readFileSync(join(h.alphaRoot, ".meetings", "openwhispr-12.md"), "utf8");
    expect(note12).toContain("skipped (older_than_last_status)");
  }, 15_000);

  test("forced resync of an unchanged meeting replays stored items with zero LLM calls and zero ID changes", async () => {
    const h = makeHarness();
    h.addNote(1, {
      title: "Weekly Sync",
      createdAt: "2026-12-01T10:00:00.000Z",
      transcript: "Alice will prepare the demo and we want better charts.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nWeekly sync summary.",
      items: [
        mItem({ kind: "todo.add", text: "Prepare the demo", quote: "prepare the demo" }),
        mItem({ kind: "wish.add", text: "Better charts", requester: "user", status: "open", quote: "want better charts" }),
      ],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);
    expect(h.calls).toHaveLength(1);

    const todosPath = join(h.alphaRoot, ".todos", "README.md");
    const wishesPath = join(h.alphaRoot, PA_DIR, "wishes.md");
    const beforeTodos = readFileSync(todosPath, "utf8");
    const beforeWishes = readFileSync(wishesPath, "utf8");

    // Forced resync with unchanged transcript: 0 new LLM calls, exact same IDs and bytes.
    const resync = await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: true });
    expect(resync.processed).toEqual([1]);
    expect(h.calls).toHaveLength(1);
    expect(readFileSync(todosPath, "utf8")).toBe(beforeTodos);
    expect(readFileSync(wishesPath, "utf8")).toBe(beforeWishes);
  });

  test("re-extract filters unedited items from digest, marks edited survivors, preserves everything on failure, and swaps unedited on success", async () => {
    const h = makeHarness();
    h.addNote(1, {
      title: "Architecture Review",
      createdAt: "2026-12-01T10:00:00.000Z",
      transcript: "We need to write tests, fix auth, add export, improve search, and decided on Postgres.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nInitial summary.",
      items: [
        mItem({ kind: "todo.add", text: "Write tests", quote: "write tests" }),
        mItem({ kind: "todo.add", text: "Fix auth", quote: "fix auth" }),
        mItem({ kind: "wish.add", text: "Add export", requester: "user", status: "open", quote: "add export" }),
        mItem({ kind: "wish.add", text: "Improve search", requester: "user", status: "open", quote: "improve search" }),
        mItem({ kind: "progress.add", date: "2026-12-01", event: "Decided on Postgres", quote: "decided on Postgres" }),
      ],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    const todosPath = join(h.alphaRoot, ".todos", "README.md");
    const wishesPath = join(h.alphaRoot, PA_DIR, "wishes.md");
    const timelinePath = join(h.alphaRoot, ".meetings", "timeline.md");

    // Human edits "Fix auth" -> "Fix OAuth login" and ticks "Improve search" to done (making them edited survivors).
    writeFileSync(todosPath, readFileSync(todosPath, "utf8").replace("Fix auth", "Fix OAuth login"));
    writeFileSync(wishesPath, readFileSync(wishesPath, "utf8").replace("⬜ Improve search", "✅ Improve search"));

    const todosBeforeFail = readFileSync(todosPath, "utf8");
    const wishesBeforeFail = readFileSync(wishesPath, "utf8");
    const timelineBeforeFail = readFileSync(timelinePath, "utf8");

    // 1. Failed re-extract must undo NOTHING.
    h.setHandler(() => {
      throw new Error("provider failure");
    });
    await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false, reextract: true });
    expect(readFileSync(todosPath, "utf8")).toBe(todosBeforeFail);
    expect(readFileSync(wishesPath, "utf8")).toBe(wishesBeforeFail);
    expect(readFileSync(timelinePath, "utf8")).toBe(timelineBeforeFail);

    // 2. Successful re-extract: digest omits unedited items and marks edited survivors; removes unedited, keeps survivors, clears timeline when 0 progress.
    let reextractPrompt = "";
    h.setHandler((_task, prompt): MeetingExtraction => {
      reextractPrompt = prompt;
      return {
        summary_md: "## Summary\nUpdated summary.",
        items: [
          mItem({ kind: "todo.add", text: "Write integration tests", quote: "write tests" }),
        ],
      };
    });
    const rRe = await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false, reextract: true });
    expect(rRe.processed).toEqual([1]);

    // Digest assertions: unedited items & old timeline block omitted; edited survivors marked.
    expect(reextractPrompt).not.toContain("Write tests");
    expect(reextractPrompt).not.toContain("Add export");
    expect(reextractPrompt).not.toContain("Decided on Postgres");
    expect(reextractPrompt).toContain("[from this meeting, edited] Fix OAuth login");
    expect(reextractPrompt).toContain("Improve search");
    expect(reextractPrompt).toContain("[from this meeting, edited]");

    // File assertions: unedited removed, edited survivors preserved, new item added, timeline block cleared.
    const todosAfter = readFileSync(todosPath, "utf8");
    expect(todosAfter).not.toContain("Write tests");
    expect(todosAfter).toContain("Fix OAuth login");
    expect(todosAfter).toContain("Write integration tests");

    const wishesAfter = readFileSync(wishesPath, "utf8");
    expect(wishesAfter).not.toContain("Add export");
    expect(wishesAfter).toContain("Improve search");

    const timelineAfter = readFileSync(timelinePath, "utf8");
    expect(timelineAfter).not.toContain("Decided on Postgres");
    expect(timelineAfter).not.toContain("<!-- pa:note:1 -->");
  }, 15_000);

  test("reroute (merge) extracts into new project first, then removes unedited todos and wishes from old project while preserving edited survivors", async () => {
    const h = makeHarness();
    // Add meeting in Meetings folder (low confidence -> auto-created new project for review).
    h.addNote(5, {
      title: "New Initiative",
      folder: 1,
      createdAt: "2026-12-02T10:00:00.000Z",
      transcript: "We will draft the proposal and want an analytics dashboard.",
    });
    h.setHandler((task) => {
      if (task === "classification") {
        return {
          project_id: null,
          confidence: 0.05,
          slug: "initiative",
          participants: ["Alice"],
          one_line_summary: "New initiative",
          candidate_project_ids: ["alpha"],
          suggested_new_folder_slug: "initiative",
          reason: "New project",
        };
      }
      return {
        summary_md: "## Summary\nInitiative summary.",
        items: [
          mItem({ kind: "todo.add", text: "Draft the proposal", quote: "draft the proposal" }),
          mItem({ kind: "wish.add", text: "Analytics dashboard", requester: "Alice", status: "open", quote: "analytics dashboard" }),
        ],
      } satisfies MeetingExtraction;
    });

    expect((await h.watcher.sync({ dryRun: false, noteId: 5, forceResync: false })).processed).toEqual([5]);
    const pending = h.db.query<{ id: string; filed_project_id: string }, [number]>(
      "SELECT id, filed_project_id FROM triage_items WHERE note_id = ? AND status = 'pending'",
    ).get(5);
    expect(pending).not.toBeNull();
    const oldProjectId = pending!.filed_project_id;
    const oldProj = h.watcher.projects().find((p) => p.route.id === oldProjectId)!;
    const oldRoot = oldProj.root!;
    expect(readFileSync(join(oldRoot, PA_DIR, "todos.md"), "utf8")).toContain("Draft the proposal");
    expect(readFileSync(join(oldRoot, PA_DIR, "wishes.md"), "utf8")).toContain("Analytics dashboard");

    // Merge into alpha: alpha gets fresh extraction, old project's unedited todo + wish are removed.
    const alphaProj = h.watcher.projects().find((p) => p.route.id === "alpha")!;
    const triageItem = h.watcher.pendingById(pending!.id)!;
    const status = await h.watcher.resolveTriage(triageItem, { action: "merge", project: alphaProj });
    expect(status).toBe("done");

    expect(readFileSync(join(h.alphaRoot, ".todos", "README.md"), "utf8")).toContain("Draft the proposal");
    expect(readFileSync(join(h.alphaRoot, PA_DIR, "wishes.md"), "utf8")).toContain("Analytics dashboard");
    // Old auto-created project's unedited items are gone (or folder cleaned up).
    if (existsSync(join(oldRoot, PA_DIR, "wishes.md"))) {
      expect(readFileSync(join(oldRoot, PA_DIR, "wishes.md"), "utf8")).not.toContain("Analytics dashboard");
    }
    expect(listOwnedItemsForSource(h.db, oldProjectId, "meeting", "5")).toHaveLength(0);
    expect(listOwnedItemsForSource(h.db, "alpha", "meeting", "5").length).toBeGreaterThanOrEqual(2);
  });

  test("per-source-kind models, provider-specific timeout, estimated tokens on kill, and global daily cap (§2 & §6)", async () => {
    const root = tempDir("pa-c5-prov-");
    mkdirSync(join(root, "state"), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    const db = openState(join(root, "state"));
    cleanups.push(() => db.close());

    const fakeCli = join(root, "fake-cli");
    writeFileSync(
      fakeCli,
      `#!${process.execPath}
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const prompt = await Bun.stdin.text();
if (prompt.includes("HANG")) {
  await Bun.sleep(5000);
}
process.stdout.write(JSON.stringify({ structured_output: { model } }));
`,
      { mode: 0o700 },
    );

    const config = loadSettings({
      configDir: join(root, "config"),
      stateDir: join(root, "state"),
      homeDir: root,
    }).get().config;
    config.providers.definitions.anthropic.model = "claude-default";
    config.providers.definitions.anthropic.models = {
      meetings: "claude-meetings-model",
      threads: "claude-threads-model",
    };

    const runner = createProviderRunner({
      db,
      config: () => config,
      cliPaths: { anthropic: fakeCli },
    });

    const { z } = await import("zod");
    const ModelEcho = z.object({ model: z.string() });
    const mRes = await runner.complete("synthesis", "hello", ModelEcho, Infinity, "meetings");
    expect(mRes.model).toBe("claude-meetings-model");
    expect(mRes.data.model).toBe("claude-meetings-model");

    const tRes = await runner.complete("synthesis", "hello", ModelEcho, Infinity, "automation:chatWishes");
    expect(tRes.model).toBe("claude-threads-model");
    expect(tRes.data.model).toBe("claude-threads-model");

    const otherRes = await runner.complete("classification", "hello", ModelEcho, Infinity, "dictation");
    expect(otherRes.model).toBe("claude-default");

    // Killed CLI on timeout records estimated input tokens in provider_runs (§6).
    await expect(runner.complete("synthesis", "HANG ".repeat(40), ModelEcho, 150, "meetings")).rejects.toThrow();
    const timedOutRow = db
      .query<{ status: string; input_tokens: number | null }, []>(
        "SELECT status, input_tokens FROM provider_runs WHERE status = 'timeout' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(timedOutRow?.status).toBe("timeout");
    expect((timedOutRow?.input_tokens ?? 0) > 0).toBe(true);

    // Global daily cap stops scheduled polls while explicit sync still runs.
    const h = makeHarness({ dailyCap: 1 });
    h.db.run(
      "INSERT INTO provider_runs (occurred_at, task, feature, provider, model, duration_ms, status) VALUES (?, 'synthesis', 'meetings', 'anthropic', 'm', 10, 'ok')",
      [h.now() - 1000],
    );
    h.addNote(99, { title: "Capped", transcript: "meeting transcript words here" });
    h.watcher.poll();
    await h.watcher.drain();
    h.advance(15_000);
    h.watcher.poll();
    await h.watcher.drain();
    expect(h.calls).toHaveLength(0);

    // Explicit sync bypasses the scheduled cap.
    expect((await h.watcher.sync({ dryRun: false, noteId: 99, forceResync: false })).processed).toEqual([99]);
    expect(h.calls).toHaveLength(1);
  });

  test("read-only todo target still writes wishes, timeline, raw, and note, logging skipped to-dos", async () => {
    const h = makeHarness({ git: true,
      beforeInit: (alphaRoot) => {
        mkdirSync(join(alphaRoot, ".todos"), { recursive: true });
        writeFileSync(join(alphaRoot, ".todos", "README.md"), "# Tracked todos\n\n- [ ] Existing\n");
        runGit(alphaRoot, "add", ".todos/README.md");
        runGit(alphaRoot, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "track todos");
      },
    });
    const trackedTodo = join(h.alphaRoot, ".todos", "README.md");
    // Trigger initial registry seeding, then revoke allowance so .todos/README.md is read-only.
    h.watcher.projects();
    h.db.run("DELETE FROM file_write_allowances WHERE project_id = 'alpha'");

    h.addNote(20, {
      title: "Read-only todo test",
      transcript: "We should update docs and want keyboard shortcuts.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nRead-only todo test.",
      items: [
        mItem({ kind: "todo.add", text: "Update docs", quote: "update docs" }),
        mItem({ kind: "wish.add", text: "Keyboard shortcuts", requester: "user", status: "open", quote: "keyboard shortcuts" }),
        mItem({ kind: "progress.add", date: "2026-12-01", event: "Reviewed docs", quote: "update docs" }),
      ],
    }));

    expect((await h.watcher.sync({ dryRun: false, noteId: 20, forceResync: false })).processed).toEqual([20]);
    // Tracked todo file untouched!
    expect(readFileSync(trackedTodo, "utf8")).toBe("# Tracked todos\n\n- [ ] Existing\n");
    // Wishes & timeline written!
    expect(readFileSync(join(h.alphaRoot, PA_DIR, "wishes.md"), "utf8")).toContain("Keyboard shortcuts");
    expect(readFileSync(join(h.alphaRoot, ".meetings", "timeline.md"), "utf8")).toContain("Reviewed docs");
    const log = readProjectLog(h.alphaRoot, [h.root], h.root);
    expect(log.some((e) => e.event.type === "skipped" && e.event.kind === "todo.add")).toBe(true);
    expect(getIndexedItem(h.db, "alpha", log.find((e) => e.event.type === "applied" && e.event.kind === "wish.add")!.event.type === "applied" ? (log.find((e) => e.event.type === "applied" && e.event.kind === "wish.add")!.event as { itemId: string }).itemId : "")).not.toBeNull();
  });

  test("R1 regressions: sole-ownership, wish details, human timeline edits, duplicate IDs, overlap guard, persisted runMode, clearTimeline sweeper, and tombstones", async () => {
    const h = makeHarness({
      beforeInit: (alphaRoot) => {
        mkdirSync(join(alphaRoot, ".todos"), { recursive: true });
        writeFileSync(
          join(alphaRoot, ".todos", "README.md"),
          "# Tasks\n\n## Existing\n\n- [ ] Human authored task <!-- pa id=huma1111 -->\n",
        );
        mkdirSync(join(alphaRoot, ".chat-wishes"), { recursive: true });
        writeFileSync(
          join(alphaRoot, ".chat-wishes", "wishes.md"),
          "# Wishes\n\n## Core\n\n- ⬜ Human authored wish <!-- pa id=humw1111 -->\n",
        );
      },
    });

    // Meeting 1 completes the human-authored task, updates the human-authored wish, adds its own wish (with ordinary link), todo (null heading -> ## Unsorted), and progress.
    h.addNote(1, {
      title: "Kickoff",
      createdAt: "2026-12-01T10:00:00.000Z",
      transcript: "We finished human authored task, human authored wish is partly done, see docs link, add follow up, and decided on v2.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nKickoff.",
      items: [
        mItem({ kind: "todo.done", id: "huma1111", quote: "finished human authored task" }),
        mItem({ kind: "wish.status", id: "humw1111", status: "partly", quote: "human authored wish is partly done" }),
        mItem({ kind: "todo.add", heading: null, text: "Follow up on launch", quote: "add follow up" }),
        mItem({ kind: "wish.add", heading: "Core", text: "See [docs](<https://example.com>) for API", requester: "user", status: "open", quote: "see docs link" }),
        mItem({ kind: "progress.add", date: "2026-12-01", event: "Decided on v2", quote: "decided on v2" }),
      ],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false })).processed).toEqual([1]);

    const todosPath = join(h.alphaRoot, ".todos", "README.md");
    const wishesPath = join(h.alphaRoot, ".chat-wishes", "wishes.md");
    const timelinePath = join(h.alphaRoot, ".meetings", "timeline.md");

    // Verify placement rules: null-heading todo landed under ## Unsorted; the wish keeps its own link and gets no source link.
    const todos1 = readFileSync(todosPath, "utf8");
    expect(todos1).toContain("## Unsorted");
    expect(todos1).toContain("Follow up on launch");
    const wishes1 = readFileSync(wishesPath, "utf8");
    expect(wishes1).not.toContain("pa-meeting://1");
    expect(wishes1).toContain("https://example.com");

    // Add a user detail sub-bullet to Meeting 1's wish, and manually edit Meeting 1's timeline block.
    const meetingWishId = parseWishes(wishes1).sections[0]!.wishes.find((w) => w.textMd.includes("https://example.com"))!.id;
    writeFileSync(wishesPath, `${wishes1.trimEnd()}\n  - User hand-written detail\n`);
    writeFileSync(timelinePath, readFileSync(timelinePath, "utf8").replace("Decided on v2", "Decided on v2 (human note)"));

    // Re-extract Meeting 1 with empty items:
    // - Human-authored task & wish MUST survive (never owned by Meeting 1).
    // - Meeting 1's wish with user detail MUST survive (never delete wish with details).
    // - Human-edited timeline block MUST survive (never overwrite/clear mismatched timeline block).
    // - Meeting 1's unedited todo ("Follow up on launch") IS removed.
    h.setHandler((): MeetingExtraction => ({ summary_md: "## Summary\nRe-extracted.", items: [] }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false, reextract: true })).processed).toEqual([1]);

    const todos2 = readFileSync(todosPath, "utf8");
    expect(todos2).toContain("Human authored task");
    expect(todos2).not.toContain("Follow up on launch");

    const wishes2 = readFileSync(wishesPath, "utf8");
    expect(wishes2).toContain("Human authored wish");
    expect(wishes2).toContain("User hand-written detail");
    expect(parseWishes(wishes2).sections[0]!.wishes.some((w) => w.id === meetingWishId)).toBe(true);

    const timeline2 = readFileSync(timelinePath, "utf8");
    expect(timeline2).toContain("Decided on v2 (human note)");

    // R2 regression: a SECOND consecutive re-extract must STILL preserve the human-edited timeline block (never adopted as PA-owned).
    expect((await h.watcher.sync({ dryRun: false, noteId: 1, forceResync: false, reextract: true })).processed).toEqual([1]);
    expect(readFileSync(timelinePath, "utf8")).toContain("Decided on v2 (human note)");

    // R2 regression: app edit -> app delete tombstones the original meeting creator + quote so re-extract never resurrects it.
    h.addNote(30, {
      title: "Delete Test",
      createdAt: "2026-12-04T10:00:00.000Z",
      transcript: "We should publish the changelog.",
    });
    h.setHandler((): MeetingExtraction => ({
      summary_md: "## Summary\nChangelog.",
      items: [mItem({ kind: "todo.add", heading: null, text: "Publish the changelog", quote: "publish the changelog" })],
    }));
    expect((await h.watcher.sync({ dryRun: false, noteId: 30, forceResync: false })).processed).toEqual([30]);
    const createdTodo = parseTodoLines(readFileSync(todosPath, "utf8")).tasks.find((t) => t.text === "Publish the changelog")!;
    const createdTodoId = createdTodo.marker!.id!;
    // Simulate app edit (todo.set) followed by app delete (todo.delete).
    await h.watcher.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "app", session: "s1", occurredAt: "2026-12-04T11:00:00.000Z" },
      items: [{ id: createdTodoId, kind: "todo.set", file: ".todos/README.md", text: "Publish the v2 changelog" }],
    });
    await h.watcher.writer.storeAndApply({
      projectId: "alpha",
      source: { kind: "app", session: "s1", occurredAt: "2026-12-04T12:00:00.000Z" },
      items: [{ id: createdTodoId, kind: "todo.delete", file: ".todos/README.md", text: "Publish the v2 changelog" }],
    });
    expect(readFileSync(todosPath, "utf8")).not.toContain("changelog");
    // Re-extracting Meeting 30 with the same quote must NOT resurrect the deleted to-do!
    expect((await h.watcher.sync({ dryRun: false, noteId: 30, forceResync: false, reextract: true })).processed).toEqual([30]);
    expect(readFileSync(todosPath, "utf8")).not.toContain("changelog");

    // Pure writer duplicate-ID guard: two lines with the same ID must never delete either line.
    const { applyItemsToTodoFile } = await import("../src/core/writer");
    const dupDoc = "- [ ] Same task <!-- pa id=dupp1111 n=1 -->\n- [ ] Edited copy <!-- pa id=dupp1111 n=1 -->\n";
    const dupRes = applyItemsToTodoFile(dupDoc, [], {
      removeIds: [{ itemId: "dupp1111", expectedText: "Same task", expectedStatus: "open" }],
    });
    expect(dupRes.changed).toBe(false);
    expect(dupRes.removedIds).toEqual([]);
    expect(dupRes.skippedRemoveIds).toEqual(["dupp1111"]);

    // Sweeper resumability for clearTimeline-only stored event.
    const { appendLogEvents } = await import("../src/core/activityLog");
    const { indexLogEvents } = await import("../src/core/activityIndex");
    writeFileSync(timelinePath, "<!-- pa:note:77 -->\n- 2026-12-01 — Old entry\n<!-- /pa:note:77 -->\n");
    const tlHash = Bun.CryptoHasher.hash("sha256", "<!-- pa:note:77 -->\n- 2026-12-01 — Old entry\n<!-- /pa:note:77 -->\n", "hex");
    const clearEvent = {
      v: 1 as const,
      eventId: "evt-clear-77",
      type: "stored" as const,
      ts: new Date(h.now()).toISOString(),
      source: { kind: "meeting" as const, noteId: 77, occurredAt: new Date(h.now()).toISOString() },
      items: [],
      clearTimeline: true,
      expectedTimelineHash: tlHash,
    };
    appendLogEvents(h.alphaRoot, "alpha", [h.root], [clearEvent], h.root);
    indexLogEvents(h.db, "alpha", [clearEvent], h.now());
    const swept = await h.watcher.writer.sweepProject("alpha");
    expect(swept.processedEvents).toBeGreaterThanOrEqual(1);
    expect(readFileSync(timelinePath, "utf8")).not.toContain("pa:note:77");
    // Second sweep finds nothing left pending.
    expect((await h.watcher.writer.sweepProject("alpha")).processedEvents).toBe(0);
  }, 15_000);
});
