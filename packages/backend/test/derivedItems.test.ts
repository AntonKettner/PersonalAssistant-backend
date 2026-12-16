import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { derivedTodoFrom, derivedWishFrom, indexLogEvents, itemOrigin, listDerivedItems, listUserAddedItems, type DerivedTodoCheck } from "../src/core/activityIndex";
import { type ActivityEvent, type LogItem } from "../src/core/activityLog";
import { openState } from "../src/core/state";
import { applyItemsToWishFile } from "../src/core/writer";

const dir = mkdtempSync(join(tmpdir(), "pa-derived-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const at = "2026-01-05T10:00:00.000Z";
const meeting = { kind: "meeting", noteId: 7, title: "Weekly sync", occurredAt: at } as const;
const thread = { kind: "thread", threadId: "t-1", title: "Chat", link: "t3://thread/t-1", occurredAt: at } as const;
const app = { kind: "app", session: "s", occurredAt: at } as const;
const todosFile = ".todos/todos.md";
const wishesFile = ".chat-wishes/wishes.md";
const fromMeeting = { kind: "meeting", title: "Weekly sync" } as const;
const fromThread = { kind: "thread", title: "Chat" } as const;
const wishId = "wish1111";
const details = ["Follow the OS setting", "Council: none", "Follow the OS setting", "Council: Opus r1 9"];

function setup(): ReturnType<typeof openState> {
  const db = openState(mkdtempSync(join(dir, "state-")));
  const events: ActivityEvent[] = [
    {
      v: 1, eventId: "e-meeting", type: "stored", ts: at, source: meeting,
      items: [
        { id: "td1", kind: "todo.add", file: todosFile, text: "Send the  draft", wishIds: ["w9"] },
        { id: "td2", kind: "todo.add", file: todosFile, text: "Book a room" },
      ],
    },
    { v: 1, eventId: "e-thread", type: "stored", ts: at, source: thread, items: [{ id: wishId, kind: "wish.add", file: wishesFile, text: "Dark mode toggle" }] },
    ...details.map((text, index): ActivityEvent => ({
      v: 1, eventId: `d${index}`, type: "applied", ts: at, storedEventId: "e-thread", source: thread, itemId: wishId, kind: "wish.detail", file: wishesFile, text,
    })),
    { v: 1, eventId: "e-app", type: "stored", ts: at, source: app, items: [{ id: "td3", kind: "todo.add", file: todosFile, text: "Typed by hand" }] },
  ];
  indexLogEvents(db, "alpha", events);
  return db;
}

const todo = (text: string, extra: Partial<DerivedTodoCheck> = {}): DerivedTodoCheck =>
  ({ text, note: null, wishIds: [], coverage: "full", ...extra });

// What the wishes file reads like after the writer applied the extraction.
const writtenFile = (): string => {
  const items: LogItem[] = [
    { id: wishId, kind: "wish.add", file: wishesFile, text: "Dark mode toggle" },
    ...details.map((text): LogItem => ({ id: wishId, kind: "wish.detail", file: wishesFile, text })),
  ];
  return applyItemsToWishFile("", items, { source: thread }).content;
};
const wishOf = (markdown: string) => parseWishes(markdown).sections.flatMap((section) => section.wishes).find((wish) => wish.id === wishId)!;

describe("derived items", () => {
  test("lists only items a meeting or thread created", () => {
    const derived = listDerivedItems(setup(), "alpha");
    expect([...derived.keys()].sort()).toEqual(["td1", "td2", wishId]);
    expect(derived.get(wishId)?.from).toEqual(fromThread);
  });

  test("a to-do stays PA's while wording, note and links read as written", () => {
    const derived = listDerivedItems(setup(), "alpha");
    expect(derivedTodoFrom(derived, "td1", todo("Send the draft", { wishIds: ["w9"] }))).toEqual(fromMeeting);
    expect(derivedTodoFrom(derived, "td1", todo("Send the final draft", { wishIds: ["w9"] }))).toBeNull();
    expect(derivedTodoFrom(derived, "td1", todo("Send the draft", { wishIds: ["w9"], note: "by Friday" }))).toBeNull();
    expect(derivedTodoFrom(derived, "td1", todo("Send the draft"))).toBeNull();
    expect(derivedTodoFrom(derived, "td1", todo("Send the draft", { wishIds: ["w9"], coverage: "partial" }))).toBeNull();
    expect(derivedTodoFrom(derived, "td2", todo("Book a room ([spec](<https://example.com>))"))).toBeNull();
  });

  test("an app status tick keeps a to-do PA's; an app delete drops it", () => {
    const db = setup();
    indexLogEvents(db, "alpha", [
      { v: 1, eventId: "a1", type: "applied", ts: at, source: app, itemId: "td2", kind: "todo.set", file: todosFile, status: "done" },
      { v: 1, eventId: "a2", type: "applied", ts: at, source: app, itemId: "td1", kind: "todo.delete", file: todosFile },
    ]);
    const derived = listDerivedItems(db, "alpha");
    expect(derivedTodoFrom(derived, "td2", todo("Book a room"))).toEqual(fromMeeting);
    expect(derived.has("td1")).toBe(false);
    indexLogEvents(db, "alpha", [
      { v: 1, eventId: "u1", type: "undone", ts: at, source: app, itemId: wishId, itemKind: "wish.add", file: wishesFile, reason: "undone_by_user" },
    ]);
    expect(listDerivedItems(db, "alpha").has(wishId)).toBe(false);
  });

  test("a wish stays PA's while its headline and note read as the writer wrote them", () => {
    const derived = listDerivedItems(setup(), "alpha");
    const file = writtenFile();
    expect(derivedWishFrom(derived, wishId, wishOf(file))).toEqual(fromThread);
    expect(derivedWishFrom(derived, wishId, wishOf(file.replace("Dark mode toggle", "Dark  mode  toggle")))).toEqual(fromThread);
    expect(derivedWishFrom(derived, wishId, wishOf(file.replace("Follow the OS setting", "Follow the system setting")))).toEqual(fromThread);
    expect(derivedWishFrom(derived, wishId, wishOf(file.replace("Dark mode toggle", "Dark theme toggle")))).toBeNull();
    expect(derivedWishFrom(derived, wishId, wishOf(file.replace("  - Follow the OS setting\n", "  - Follow the OS setting\n  - Note: mine\n")))).toBeNull();
    expect(file).not.toContain("t3://thread/t-1");
    const legacy = file.replace("Dark mode toggle", "Dark mode toggle ([Chat](<t3://thread/t-1>))");
    expect(derivedWishFrom(derived, wishId, wishOf(legacy))).toEqual(fromThread);
    expect(derivedWishFrom(derived, wishId, wishOf(legacy.replace("(<t3://thread/t-1>)", "(<https://example.com>)")))).toBeNull();
    expect(derivedWishFrom(derived, wishId, wishOf(file.replace(" <!-- pa id=", " <!-- pa id=extra0001 --> <!-- pa id=")))).toBeNull();
  });

  test("a headline that starts with an emoji reads back as written, and a meeting's current title wins over the logged one", () => {
    const db = openState(mkdtempSync(join(dir, "state-")));
    db.run("INSERT INTO note_sync_state (note_id, title, status, transcript_sha256, last_seen_change_at, attempts, updated_at) VALUES (7, 'Renamed sync', 'done', 'x', 0, 0, 0)");
    indexLogEvents(db, "alpha", [
      { v: 1, eventId: "e-emoji", type: "stored", ts: at, source: meeting, items: [{ id: wishId, kind: "wish.add", file: wishesFile, text: "✅ Show a checkmark" }] },
    ]);
    const file = applyItemsToWishFile("", [{ id: wishId, kind: "wish.add", file: wishesFile, text: "✅ Show a checkmark" }], { source: meeting }).content;
    expect(derivedWishFrom(listDerivedItems(db, "alpha"), wishId, wishOf(file))).toEqual({ kind: "meeting", title: "Renamed sync" });
  });

  test("an item keeps its creator through edits: the thread or meeting, or the owner who added it in the app", () => {
    const db = setup();
    indexLogEvents(db, "alpha", [
      { v: 1, eventId: "a1", type: "applied", ts: at, source: app, itemId: "td1", kind: "todo.set", file: todosFile, text: "Send the final draft" },
      { v: 1, eventId: "a2", type: "applied", ts: at, source: app, itemId: "wish2222", kind: "wish.add", file: wishesFile, text: "Typed wish" },
      { v: 1, eventId: "a3", type: "applied", ts: at, source: app, itemId: "wish3333", kind: "wish.set", file: wishesFile, text: "Adopted wish" },
    ]);
    const origin = (id: string) => itemOrigin(listDerivedItems(db, "alpha"), listUserAddedItems(db, "alpha"), id);
    expect(origin("td1")).toEqual({ kind: "meeting", noteId: 7, title: "Weekly sync" });
    expect(origin(wishId)).toEqual({ kind: "thread", threadId: "t-1", title: "Chat", link: "t3://thread/t-1" });
    expect(origin("td3")).toEqual({ kind: "user" });
    expect(origin("wish2222")).toEqual({ kind: "user" });
    expect(origin("wish3333")).toBeNull();
  });
});
