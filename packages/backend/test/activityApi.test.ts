import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { createActivityApi } from "../src/core/activityApi";
import { getIndexedItem, indexLogEvents, isItemTombstoned } from "../src/core/activityIndex";
import { type SourceRef } from "../src/core/activityLog";
import { createProjectLocks } from "../src/core/projectLock";
import { createProjectRegistry } from "../src/core/registry";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { createProjectWriter } from "../src/core/writer";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return realpathSync(dir);
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function makeEnv(prefix = "pa-c6-", aliases = new Map<string, string>()) {
  const root = tempDir(prefix);
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const privat = join(root, "Privat");
  const projects = join(root, "Projects");
  const alpha = join(privat, "alpha");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projects, { recursive: true });
  mkdirSync(join(alpha, ".todos"), { recursive: true });
  mkdirSync(join(alpha, ".chat-wishes"), { recursive: true });
  mkdirSync(join(alpha, ".meetings"), { recursive: true });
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
  writeFileSync(join(alpha, ".todos/README.md"), "# Todos\n\n- [ ] Existing task <!-- pa id=t-existing -->\n");
  writeFileSync(
    join(alpha, ".chat-wishes/wishes.md"),
    "# Wishes\n\n## Core\n\n- ⬜ Sorting works ([Thread A](<https://app.t3.codes/threads/p/t1>)) <!-- pa id=w-existing -->\n",
  );
  writeFileSync(join(alpha, ".meetings/timeline.md"), "# Timeline\n\n");

  const db = openState(stateDir);
  const settings = loadSettings({ configDir, stateDir, homeDir: root });
  const registry = createProjectRegistry({
    db,
    settings: () => settings.get(),
    homeDir: root,
  });
  registry.list(true);
  const locks = createProjectLocks();
  let editorOpen = false;
  const writer = createProjectWriter({
    db,
    registry,
    locks,
    allowedRoots: () => [privat, projects],
    backupDir: join(stateDir, "backups"),
    homeDir: root,
  });
  const api = createActivityApi({
    wishAliases: () => aliases,
    db,
    registry,
    locks,
    allowedRoots: () => [privat, projects],
    homeDir: root,
    hasOpenEditor: () => editorOpen,
    meetingTitle: (id) => (id === 55 ? "Habermas Besprechung" : null),
  });
  return {
    root,
    alpha,
    db,
    registry,
    writer,
    api,
    setEditorOpen: (open: boolean) => {
      editorOpen = open;
    },
  };
}

describe("C6: Activity API, undo, refusal reasons, and multi-source wishes", () => {
  test("lists activity with quotes and links, and undoes all item kinds cleanly", async () => {
    const env = makeEnv("pa-c6-undo-");
    const meetingSource: SourceRef = {
      kind: "meeting",
      noteId: 55,
      title: "Habermas Besprechung",
      occurredAt: "2026-12-01T10:00:00.000Z",
    };

    const { storedEventId } = await env.writer.storeAndApply({
      projectId: "alpha",
      source: meetingSource,
      items: [
        {
          id: "t-new",
          kind: "todo.add",
          file: ".todos/README.md",
          text: "Send benchmark results",
          quote: "Please send the benchmark results by Friday.",
        },
        {
          id: "t-existing",
          kind: "todo.done",
          file: ".todos/README.md",
          text: "Existing task",
          from: false,
          quote: "We already finished the existing task.",
        },
        {
          id: "w-new",
          kind: "wish.add",
          file: ".chat-wishes/wishes.md",
          heading: "Core",
          text: "Export PDF reports",
          status: "open",
          quote: "I wish we could export PDF reports.",
        },
        {
          id: "w-existing",
          kind: "wish.status",
          file: ".chat-wishes/wishes.md",
          from: "open",
          status: "done",
          quote: "Sorting works great now.",
        },
        {
          id: "w-existing",
          kind: "wish.detail",
          file: ".chat-wishes/wishes.md",
          text: "Verified with 10k rows",
          quote: "We verified sorting with 10k rows.",
        },
        {
          id: "p-1",
          kind: "progress.add",
          file: ".meetings/timeline.md",
          date: "2026-12-01",
          event: "Shipped v2 sorting",
          quote: "We shipped v2 sorting today.",
        },
      ],
    });

    const listed = env.api.listActivity({ projectId: "alpha" });
    expect(listed.groups.length).toBe(1);
    const group = listed.groups[0]!;
    expect(group.source.kind).toBe("meeting");
    expect(group.source.noteId).toBe(55);
    expect(group.source.link).toBe("pa-meeting://55");
    expect(group.source.title).toBe("Habermas Besprechung");
    expect(group.items.length).toBe(6);
    expect(group.items.every((i) => i.outcome === "applied" && i.canUndo && Boolean(i.quote))).toBe(true);

    // Undo whole source (all 6 items).
    const undoAll = await env.api.undoActivity({ projectId: "alpha", storedEventId });
    expect(undoAll.ok).toBe(true);
    expect(undoAll.refused).toEqual([]);
    expect(undoAll.undone.length).toBe(6);

    // Verify files on disk reverted cleanly.
    const todosAfter = readFileSync(join(env.alpha, ".todos/README.md"), "utf8");
    expect(todosAfter).not.toContain("Send benchmark results");
    expect(todosAfter).toContain("- [ ] Existing task");

    const wishesAfter = readFileSync(join(env.alpha, ".chat-wishes/wishes.md"), "utf8");
    expect(wishesAfter).not.toContain("Export PDF reports");
    expect(wishesAfter).toContain("- ⬜ Sorting works");
    expect(wishesAfter).not.toContain("Verified with 10k rows");

    const timelineAfter = readFileSync(join(env.alpha, ".meetings/timeline.md"), "utf8");
    expect(timelineAfter).not.toContain("Shipped v2 sorting");
    expect(timelineAfter).not.toContain("pa:note:55");

    // Non-creation undos (todo.done, wish.status) must NOT mark the underlying items deleted in item_index.
    expect(getIndexedItem(env.db, "alpha", "t-existing")?.deleted).toBe(false);
    expect(getIndexedItem(env.db, "alpha", "t-existing")?.status).toBe("open");
    expect(getIndexedItem(env.db, "alpha", "w-existing")?.deleted).toBe(false);
    expect(getIndexedItem(env.db, "alpha", "w-existing")?.status).toBe("open");

    // Tombstone created for undone creation so replay won't bring it back.
    expect(isItemTombstoned(env.db, "alpha", "meeting", "55", "todo.add", "t-new", "Please send the benchmark results by Friday.")).toBe(true);

    // Second undo is refused with already_undone.
    const again = await env.api.undoActivity({ projectId: "alpha", storedEventId, itemId: "t-new" });
    expect(again.ok).toBe(false);
    expect(again.error).toBe("already_undone");
  }, 15_000);

  test("refuses undo when a person or a later entry changed the item since, or when editor is open", async () => {
    const env = makeEnv("pa-c6-refuse-");
    const m1: SourceRef = { kind: "meeting", noteId: 10, title: "Meeting 1", occurredAt: "2026-12-01T10:00:00.000Z" };
    const m2: SourceRef = { kind: "meeting", noteId: 11, title: "Meeting 2", occurredAt: "2026-12-02T10:00:00.000Z" };

    const { storedEventId: ev1Id } = await env.writer.storeAndApply({
      projectId: "alpha",
      source: m1,
      items: [
        { id: "todo-1", kind: "todo.add", file: ".todos/README.md", text: "Item one", quote: "Do item one" },
        { id: "todo-2", kind: "todo.add", file: ".todos/README.md", text: "Item two", quote: "Do item two" },
      ],
    });

    // Later meeting completes todo-1.
    await env.writer.storeAndApply({
      projectId: "alpha",
      source: m2,
      items: [{ id: "todo-1", kind: "todo.done", file: ".todos/README.md", text: "Item one", from: false, quote: "Item one is done" }],
    });

    // Human edits todo-2 directly on disk.
    const todoFile = join(env.alpha, ".todos/README.md");
    writeFileSync(todoFile, readFileSync(todoFile, "utf8").replace("Item two", "Item two (edited by user)"));

    const listed = env.api.listActivity({ projectId: "alpha" });
    const g1 = listed.groups.find((g) => g.id === ev1Id)!;
    const e1 = g1.items.find((i) => i.itemId === "todo-1")!;
    const e2 = g1.items.find((i) => i.itemId === "todo-2")!;
    expect(e1.canUndo).toBe(false);
    expect(e1.undoRefusalReason).toBe("changed_by_later_entry");
    expect(e2.canUndo).toBe(false);
    expect(e2.undoRefusalReason).toBe("changed_by_user");

    // Whole-source undo refuses both with exact reasons.
    const res = await env.api.undoActivity({ projectId: "alpha", storedEventId: ev1Id });
    expect(res.ok).toBe(false);
    expect(res.refused).toContainEqual({ itemId: "todo-1", kind: "todo.add", reason: "changed_by_later_entry" });
    expect(res.refused).toContainEqual({ itemId: "todo-2", kind: "todo.add", reason: "changed_by_user" });

    // Open editor refuses undo.
    env.setEditorOpen(true);
    const editorRes = await env.api.undoActivity({ projectId: "alpha", storedEventId: ev1Id, itemId: "todo-1" });
    expect(editorRes.ok).toBe(false);
    expect(editorRes.error).toBe("editor_open");
  });

  test("direct undo refuses an added to-do whose meeting stamp changed", async () => {
    const env = makeEnv("pa-c6-stamp-");
    const ts = "2026-12-01T10:00:00Z";
    const source = { kind: "meeting" as const, noteId: 42, occurredAt: ts };
    const file = ".todos/README.md";
    const path = join(env.alpha, file);
    const text = "Verify rollout";
    writeFileSync(path, `- [ ] ${text} <!-- pa id=stamped n=42 -->\n`);
    indexLogEvents(env.db, "alpha", [
      { v: 1, type: "stored", eventId: "stamped-stored", ts, source, items: [
        { kind: "todo.add", id: "stamped", file, text, noteId: 42 },
      ] },
      { v: 1, type: "applied", eventId: "stamped-applied", storedEventId: "stamped-stored", ts, source,
        kind: "todo.add", itemId: "stamped", file, text },
    ]);
    const listed = () => env.api.listActivity({ projectId: "alpha" }).groups[0]?.items[0];
    expect(listed()?.canUndo).toBe(true);

    const changed = `- [ ] ${text} <!-- pa id=stamped n=43 -->\n`;
    writeFileSync(path, changed);
    expect(listed()).toMatchObject({ canUndo: false, undoRefusalReason: "changed_by_user" });
    const result = await env.api.undoActivity({ projectId: "alpha", storedEventId: "stamped-stored", itemId: "stamped" });
    expect(result).toMatchObject({ ok: false, error: "changed_by_user" });
    expect(readFileSync(path, "utf8")).toBe(changed);
  });

  test("parseWishes collects multiple thread and meeting sources per wish", () => {
    const md = [
      "# Wishes",
      "",
      "## Core",
      "",
      "- ⬜ Unified search ([Thread A](<https://app.t3.codes/threads/p/t1>)) <!-- pa id=w1 -->",
      "  - Also requested in [Weekly Sync](<pa-meeting://42>)",
      "- ⬜ Meeting only ([Kickoff](<pa-meeting://7>)) <!-- pa id=w2 -->",
    ].join("\n");
    const parsed = parseWishes(md);
    const wishes = parsed.sections[0]!.wishes;
    expect(wishes[0]!.sources).toEqual([
      { threadId: "t1", title: "Thread A", link: "https://app.t3.codes/threads/p/t1" },
      { threadId: "meeting:42", title: "Weekly Sync", link: "pa-meeting://42" },
    ]);
    expect(wishes[1]!.sources).toEqual([
      { threadId: "meeting:7", title: "Kickoff", link: "pa-meeting://7" },
    ]);
  });

  test("R1 regressions: duplicate wish markers, timeline block scoping, multi-op same itemId, and unblocking after later undo", async () => {
    const env = makeEnv("pa-c6-r1-");
    const m1: SourceRef = { kind: "meeting", noteId: 20, title: "M1", occurredAt: "2026-12-01T10:00:00.000Z" };
    const m2: SourceRef = { kind: "meeting", noteId: 21, title: "M2", occurredAt: "2026-12-02T10:00:00.000Z" };

    // 1. Multi-op same itemId in one stored event (wish.status + wish.detail) undo independently.
    const { storedEventId: ev1 } = await env.writer.storeAndApply({
      projectId: "alpha",
      source: m1,
      items: [
        { id: "todo-a", kind: "todo.add", file: ".todos/README.md", text: "Task A", quote: "Do task A" },
        { id: "w-existing", kind: "wish.status", file: ".chat-wishes/wishes.md", from: "open", status: "done", quote: "Sorting is done" },
        { id: "w-existing", kind: "wish.detail", file: ".chat-wishes/wishes.md", text: "Benchmarked 10k rows", quote: "We benchmarked 10k rows" },
        { id: "prog-a", kind: "progress.add", file: ".meetings/timeline.md", date: "2026-12-01", event: "Shipped A", quote: "Shipped A" },
      ],
    });

    // Undo ONLY wish.detail -> wish.status stays applied and undoable.
    const undoDetail = await env.api.undoActivity({
      projectId: "alpha",
      storedEventId: ev1,
      itemId: "w-existing",
      itemKind: "wish.detail",
      itemText: "Benchmarked 10k rows",
    });
    expect(undoDetail.ok).toBe(true);
    const afterDetail = env.api.listActivity({ projectId: "alpha" }).groups.find((g) => g.id === ev1)!;
    expect(afterDetail.items.find((i) => i.kind === "wish.detail")?.outcome).toBe("undone");
    expect(afterDetail.items.find((i) => i.kind === "wish.status")?.outcome).toBe("applied");
    expect(afterDetail.items.find((i) => i.kind === "wish.status")?.canUndo).toBe(true);

    // 2. Duplicate pa id= markers in wishes.md -> refused with ambiguous_id (never edits first line).
    const wishesPath = join(env.alpha, ".chat-wishes/wishes.md");
    writeFileSync(wishesPath, readFileSync(wishesPath, "utf8") + "- ✅ Duplicate line <!-- pa id=w-existing -->\n");
    const dupRes = await env.api.undoActivity({
      projectId: "alpha",
      storedEventId: ev1,
      itemId: "w-existing",
      itemKind: "wish.status",
    });
    expect(dupRes.ok).toBe(false);
    expect(dupRes.error).toBe("ambiguous_id");

    // 3. Timeline undo scoped strictly to source's pa:note block (human line outside block is never deleted).
    const timelinePath = join(env.alpha, ".meetings/timeline.md");
    writeFileSync(timelinePath, "# Timeline\n\n- 2026-12-01 — Shipped A\n\n");
    const tlRes = await env.api.undoActivity({
      projectId: "alpha",
      storedEventId: ev1,
      itemId: "prog-a",
      itemKind: "progress.add",
    });
    expect(tlRes.ok).toBe(false);
    expect(tlRes.error).toBe("changed_by_user");
    expect(readFileSync(timelinePath, "utf8")).toContain("- 2026-12-01 — Shipped A");

    // 4. Undoing a later entry (M2 todo.done) unblocks undoing the earlier entry (M1 todo.add).
    const { storedEventId: ev2 } = await env.writer.storeAndApply({
      projectId: "alpha",
      source: m2,
      items: [{ id: "todo-a", kind: "todo.done", file: ".todos/README.md", text: "Task A", from: false, quote: "Task A done" }],
    });
    const blocked = await env.api.undoActivity({ projectId: "alpha", storedEventId: ev1, itemId: "todo-a", itemKind: "todo.add" });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe("changed_by_later_entry");

    const undoM2 = await env.api.undoActivity({ projectId: "alpha", storedEventId: ev2, itemId: "todo-a", itemKind: "todo.done" });
    expect(undoM2.ok).toBe(true);
    const unblocked = await env.api.undoActivity({ projectId: "alpha", storedEventId: ev1, itemId: "todo-a", itemKind: "todo.add" });
    expect(unblocked.ok).toBe(true);
  }, 15_000);
});

test("item history scopes actual writes to one project and kind, newest first", () => {
  const { alpha, db, api } = makeEnv();
  const ts = "2026-12-10T00:00:00Z";
  const base = { v: 1, ts, source: { kind: "app", occurredAt: ts }, itemId: "x", file: "tasks.md" } as const;
  indexLogEvents(db, "alpha", [
    { ...base, eventId: "first", type: "applied", kind: "todo.add", text: "First" },
    { ...base, eventId: "other", type: "applied", kind: "wish.set" },
    { ...base, eventId: "skip", type: "skipped", kind: "todo.set", reason: "write_aborted" },
    { ...base, eventId: "edit", type: "applied", kind: "todo.set", status: "done" },
    { ...base, eventId: "undo", type: "undone", itemKind: "todo.done", restoredStatus: "open" },
  ]);
  const history = api.itemHistory(alpha, "todo", "x");
  expect(history.map(row => row.id)).toEqual(["undo", "edit", "first"]);
  expect(history[0]?.status).toBe("open");
  expect(api.itemHistory(alpha, "wish", "x").map(row => row.id)).toEqual(["other"]);
  expect(api.itemHistory(alpha, "todo", "y")).toEqual([]);
  expect(api.itemHistory(join(alpha, "child"), "todo", "x")).toEqual([]);
});

test("the first page's total counts exactly the groups the list returns", () => {
  const { db, api } = makeEnv();
  const ts = "2026-12-10T00:00:00Z";
  const base = { v: 1, ts, source: { kind: "app", occurredAt: ts }, itemId: "x", file: "tasks.md" } as const;
  indexLogEvents(db, "alpha", [
    { ...base, eventId: "first", type: "applied", kind: "todo.add", text: "First" },
    { ...base, eventId: "other", type: "applied", kind: "wish.set" },
    { ...base, eventId: "skip", type: "skipped", kind: "todo.set", reason: "write_aborted" },
    { ...base, eventId: "undo", type: "undone", itemKind: "todo.done", restoredStatus: "open" },
  ]);
  const all = api.listActivity({ limit: 200 });
  // The undone row names no list kind, so neither the list nor the total has it.
  expect(all.groups.map((g) => g.id)).toEqual(["other", "first"]);
  expect(all).toMatchObject({ total: 2, byProject: { alpha: { count: 2, latest: ts } } });
  expect(api.listActivity({ projectIds: ["nobody"] })).toMatchObject({ total: 0, byProject: {} });
});

test("metadata paginates beside its creator without taking ownership or blocking either Undo check", async () => {
  const { writer, api, alpha, db } = makeEnv();
  const file = ".todos/README.md";
  const { storedEventId } = await writer.storeAndApply({
    projectId: "alpha",
    source: { kind: "meeting", noteId: 99, occurredAt: "2026-03-01T10:00:00Z" },
    items: [{ id: "kept", kind: "todo.add", file, text: "Check draft" }],
  });
  const original = getIndexedItem(db, "alpha", "kept");
  const path = join(alpha, file);
  writeFileSync(path, readFileSync(path, "utf8").replace("id=kept", "id=kept cat=infra"));
  const ts = new Date(Date.now() + 1).toISOString();
  indexLogEvents(db, "alpha", [{
    v: 1, type: "applied", eventId: "category", ts, kind: "todo.meta", itemId: "kept", file, text: "Check draft",
    source: { kind: "app", session: "pa-agent-" + crypto.randomUUID(), occurredAt: ts },
    changes: [{ field: "category", before: null, after: "infra" }],
  }]);
  const first = api.listActivity({ limit: 1 });
  expect(first.groups[0]).toMatchObject({ source: { kind: "agent" }, items: [{ canUndo: false, itemId: "kept" }] });
  expect(first.hasMore).toBe(true);
  expect(first).toMatchObject({ total: 2, byProject: { alpha: { count: 2, latest: ts } } });
  const second = api.listActivity({ limit: 1, cursor: first.nextCursor! });
  expect(second.total).toBeUndefined();
  expect(second.groups[0]?.items[0]).toMatchObject({ canUndo: true, itemId: "kept" });
  expect(second.hasMore).toBe(false);
  expect(getIndexedItem(db, "alpha", "kept")).toEqual(original);
  expect((await api.undoActivity({ projectId: "alpha", storedEventId })).ok).toBe(true);
  const history = api.itemHistory(alpha, "todo", "kept");
  expect(history.find(c => c.kind === "undo")).toMatchObject({ actor: "manual", link: "pa-meeting://99" });
  expect(history.find(c => c.kind === "todo.add")?.changes).toContainEqual({ field: "text", before: null, after: "Check draft" });
});

test("a later note survives status Undo, but still protects the created wish from deletion", async () => {
  const { writer, api, alpha, db } = makeEnv();
  const file = ".chat-wishes/wishes.md";
  const { storedEventId } = await writer.storeAndApply({
    projectId: "alpha",
    source: { kind: "meeting", noteId: 99, occurredAt: "2026-03-01T10:00:00Z" },
    items: [
      { id: "w-existing", kind: "wish.status", file, from: "open", status: "done" },
      { id: "w-created", kind: "wish.add", file, text: "New wish", status: "open" },
    ],
  });
  const path = join(alpha, file);
  const ts = new Date(Date.now() + 1).toISOString();
  for (const itemId of ["w-existing", "w-created"]) {
    const text = readFileSync(path, "utf8").replace(new RegExp(".*id=" + itemId + ".*"), "$&\n  - Note: Keep " + itemId);
    writeFileSync(path, text);
    indexLogEvents(db, "alpha", [{
      v: 1, type: "applied", eventId: "note-" + itemId, ts, kind: "wish.set", itemId, file,
      source: { kind: "app", occurredAt: ts }, changes: [{ field: "note", before: null, after: "Keep " + itemId }],
    }]);
  }
  const group = api.listActivity().groups.find(g => g.id === storedEventId)!;
  expect(group.items.map(i => i.canUndo)).toEqual([true, false]);
  expect((await api.undoActivity({ projectId: "alpha", storedEventId, itemId: "w-existing" })).ok).toBe(true);
  expect(readFileSync(path, "utf8")).toContain("Note: Keep w-existing");
  expect((await api.undoActivity({ projectId: "alpha", storedEventId, itemId: "w-created" })).refused[0]?.reason).toBe("changed_by_user");
});

test("a batch assigns the saved status to the status action only", async () => {
  const { writer, api, alpha, db } = makeEnv();
  const file = ".chat-wishes/wishes.md";
  const id = "w-batch";
  await writer.storeAndApply({
    projectId: "alpha",
    source: { kind: "meeting", noteId: 99, occurredAt: "2026-03-01T10:00:00Z" },
    items: [
      { id, kind: "wish.add", file, text: "New wish", status: "open" },
      { id, kind: "wish.status", file, from: "open", status: "done" },
    ],
  });
  const history = api.itemHistory(alpha, "wish", id);
  expect(history.find(c => c.kind === "wish.status")?.changes).toEqual([{ field: "status", before: "open", after: "done" }]);
  expect(history.find(c => c.kind === "wish.add")?.changes?.map(c => c.field)).not.toContain("status");
  db.close();
});

test("the feed and Undo use the saved partial to-do status", async () => {
  const env = makeEnv("pa-undo-partly-");
  const file = join(env.alpha, ".todos/README.md");
  writeFileSync(file, "- [/] Halfway <!-- pa id=halfway1 -->\n");
  const { storedEventId } = await env.writer.storeAndApply({
    projectId: "alpha",
    source: { kind: "meeting", noteId: 55, occurredAt: "2026-12-01T10:00:00.000Z" },
    items: [{ id: "halfway1", kind: "todo.done", file: ".todos/README.md", text: "Halfway", from: false, quote: "Done" }],
  });
  const group = env.api.listActivity({ projectId: "alpha" }).groups.find(g => g.id === storedEventId);
  expect(group?.items[0]?.fromStatus).toBe("partly");
  expect((await env.api.undoActivity({ projectId: "alpha", storedEventId })).ok).toBe(true);
  expect(readFileSync(file, "utf8")).toContain("- [/] Halfway");
  expect(env.api.itemHistory(env.alpha, "todo", "halfway1")[0]?.status).toBe("partly");
  expect(getIndexedItem(env.db, "alpha", "halfway1")?.status).toBe("partly");
});

test("merged wish history retains original wish IDs without treating them as linked to-dos", () => {
  const { alpha, db, api } = makeEnv("pa-merged-history-", new Map([["old1", "kept"]]));
  const ts = "2026-12-10T00:00:00Z";
  const base = { v: 1, ts, source: { kind: "app", occurredAt: ts }, type: "applied", file: "tasks.md" } as const;
  indexLogEvents(db, "alpha", [
    { ...base, eventId: "prior", kind: "wish.set", itemId: "old1", changes: [{ field: "note", before: null, after: "context" }] },
    { ...base, eventId: "linked", kind: "todo.set", itemId: "task", relatedWishIds: ["old1"] },
  ]);
  expect(api.itemHistory(alpha, "wish", "kept")).toMatchObject([
    { kind: "wish.links", itemId: "kept", relatedTodoId: "task" },
    { kind: "wish.set", itemId: "old1", changes: [{ field: "note", after: "context" }] },
  ]);
});

test("a batch can undo completion and creation of a partly done to-do", async () => {
  const { writer, api, alpha } = makeEnv();
  const file = ".todos/README.md";
  const id = "partbatch";
  const { storedEventId } = await writer.storeAndApply({
    projectId: "alpha",
    source: { kind: "meeting", noteId: 55, occurredAt: "2026-12-01T10:00:00Z" },
    items: [
      { id, kind: "todo.add", file, text: "Halfway", status: "partly", wishIds: ["linkedwish"] },
      { id, kind: "todo.done", file, text: "Halfway", from: false },
    ],
  });
  expect(api.itemHistory(alpha, "wish", "linkedwish")).toHaveLength(1);
  expect(api.itemHistory(alpha, "todo", id).find(e => e.kind === "todo.done")?.changes)
    .toContainEqual({ field: "status", before: "partly", after: "done" });
  expect(await api.undoActivity({ projectId: "alpha", storedEventId })).toMatchObject({ ok: true, refused: [] });
  expect(readFileSync(join(alpha, file), "utf8")).not.toContain(id);
});

test("several sub-points retain their own text without attributing the batch delta to one", async () => {
  const { writer, api, alpha } = makeEnv();
  const file = ".chat-wishes/wishes.md";
  const id = "detail01";
  writeFileSync(join(alpha, file), "- ⬜ Example <!-- pa id=detail01 -->\n  - Existing\n");
  await writer.storeAndApply({
    projectId: "alpha",
    source: { kind: "meeting", noteId: 55, occurredAt: "2026-12-01T10:00:00Z" },
    items: ["New", "Existing"].map(text => ({ id, kind: "wish.detail" as const, file, text })),
  });
  const edits = api.itemHistory(alpha, "wish", id);
  expect(edits.map(e => e.text).sort()).toEqual(["Existing", "New"]);
  expect(edits.some(e => e.changes?.length)).toBe(false);
});

test("Undo of a delete revives the item with its original owner and clears its tombstone", () => {
  const { db } = makeEnv();
  const ts = "2026-12-10T00:00:00Z";
  const thread = { kind: "thread", threadId: "th1", occurredAt: ts } as const;
  const app = { kind: "app", session: "s", occurredAt: ts } as const;
  const run = ["- [ ] Ship it <!-- pa id=todo0001 -->"];
  const tombstoned = (id: string) => db.query("SELECT 1 FROM item_tombstones WHERE project_id = 'alpha' AND item_id = ?").get(id) !== null;
  indexLogEvents(db, "alpha", [
    { v: 1, eventId: "made", type: "stored", ts, source: thread, items: [
      { id: "todo0001", kind: "todo.add", file: "tasks.md", text: "Ship it", quote: "ship it" },
      { id: "wish0001", kind: "wish.add", file: "wishes.md", text: "Faster", quote: "faster" },
    ] },
    { v: 1, eventId: "del-t", type: "applied", ts, source: app, itemId: "todo0001", kind: "todo.delete", file: "tasks.md", text: "Ship it", run },
    { v: 1, eventId: "del-w", type: "undone", ts, source: app, itemId: "wish0001", itemKind: "wish", file: "wishes.md", reason: "deleted_by_user", run },
  ]);
  for (const id of ["todo0001", "wish0001"]) {
    expect(getIndexedItem(db, "alpha", id)?.deleted).toBe(true);
    expect(tombstoned(id)).toBe(true);
  }
  indexLogEvents(db, "alpha", [
    { v: 1, eventId: "back-t", type: "applied", ts, source: app, itemId: "todo0001", kind: "todo.restore", file: "tasks.md", text: "Ship it" },
    { v: 1, eventId: "back-w", type: "applied", ts, source: app, itemId: "wish0001", kind: "wish.restore", file: "wishes.md", text: "Faster" },
  ]);
  for (const id of ["todo0001", "wish0001"]) {
    expect(getIndexedItem(db, "alpha", id)).toMatchObject({ deleted: false, sourceKind: "thread", sourceId: "th1", ownerEventId: "made" });
    expect(tombstoned(id)).toBe(false);
  }
});
