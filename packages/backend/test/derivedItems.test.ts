import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { derivedFromOf, indexLogEvents, listDerivedItems, type DerivedCheck } from "../src/core/activityIndex";
import { type ActivityEvent } from "../src/core/activityLog";
import { parseTrailingMarker } from "../src/core/markers";
import { applyItemsToWishFile } from "../src/core/writer";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { openState } from "../src/core/state";

const dir = mkdtempSync(join(tmpdir(), "pa-derived-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const at = "2026-01-05T10:00:00.000Z";
const meeting = { kind: "meeting", noteId: 7, title: "Weekly sync", occurredAt: at } as const;
const thread = { kind: "thread", threadId: "t-1", title: "Chat", link: "t3://thread/t-1", occurredAt: at } as const;
const app = { kind: "app", session: "s", occurredAt: at } as const;
const todosFile = ".todos/todos.md";
const wishesFile = ".chat-wishes/wishes.md";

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
    {
      v: 1, eventId: "e-thread", type: "stored", ts: at, source: thread,
      items: [{ id: "wish1111", kind: "wish.add", file: wishesFile, text: "Dark mode toggle" }],
    },
    { v: 1, eventId: "d1", type: "applied", ts: at, storedEventId: "e-thread", source: thread, itemId: "wish1111", kind: "wish.detail", file: wishesFile, text: "Follow the OS setting" },
    {
      v: 1, eventId: "e-app", type: "stored", ts: at, source: app,
      items: [{ id: "td3", kind: "todo.add", file: todosFile, text: "Typed by hand" }],
    },
  ];
  indexLogEvents(db, "alpha", events);
  return db;
}

const todo = (text: string, extra: Partial<Extract<DerivedCheck, { kind: "todo" }>> = {}): DerivedCheck =>
  ({ kind: "todo", text, note: null, wishIds: [], coverage: "full", ...extra });
const wish = (text: string, detailMd: string | null = "- Follow the OS setting", note: string | null = null): DerivedCheck =>
  ({ kind: "wish", text, note, detailMd });
const fromMeeting = { kind: "meeting", title: "Weekly sync" } as const;
const fromThread = { kind: "thread", title: "Chat" } as const;

describe("derived items", () => {
  test("lists only items a meeting or thread created", () => {
    const derived = listDerivedItems(setup(), "alpha");
    expect([...derived.keys()].sort()).toEqual(["td1", "td2", "wish1111"]);
    expect(derived.get("wish1111")?.from).toEqual(fromThread);
  });

  test("stays derived while it reads exactly as the writer wrote it", () => {
    const derived = listDerivedItems(setup(), "alpha");
    expect(derivedFromOf(derived, "td1", todo("Send the draft", { wishIds: ["w9"] }))).toEqual(fromMeeting);
    expect(derivedFromOf(derived, "wish1111", wish("Dark mode toggle ([Chat](<t3://thread/t-1>))"))).toEqual(fromThread);
    expect(derivedFromOf(derived, "wish1111", wish("Dark mode toggle"))).toEqual(fromThread);
  });

  test("a rewording, note, link, coverage or detail change makes it the user's", () => {
    const derived = listDerivedItems(setup(), "alpha");
    expect(derivedFromOf(derived, "td1", todo("Send the final draft", { wishIds: ["w9"] }))).toBeNull();
    expect(derivedFromOf(derived, "td1", todo("Send the draft", { wishIds: ["w9"], note: "by Friday" }))).toBeNull();
    expect(derivedFromOf(derived, "td1", todo("Send the draft"))).toBeNull();
    expect(derivedFromOf(derived, "td1", todo("Send the draft", { wishIds: ["w9"], coverage: "partial" }))).toBeNull();
    expect(derivedFromOf(derived, "td2", todo("Book a room ([spec](<https://example.com>))"))).toBeNull();
    expect(derivedFromOf(derived, "wish1111", wish("Dark mode toggle ([other](<https://example.com>))"))).toBeNull();
    expect(derivedFromOf(derived, "wish1111", wish("Dark mode toggle", "- Follow the system setting"))).toBeNull();
    expect(derivedFromOf(derived, "wish1111", wish("Dark mode toggle", null))).toBeNull();
    expect(derivedFromOf(derived, "wish1111", wish("Dark mode toggle", "- Follow the OS setting\n> my quote"))).toBeNull();
  });

  test("an app status tick keeps it derived; an app delete drops it", () => {
    const db = setup();
    indexLogEvents(db, "alpha", [
      { v: 1, eventId: "a1", type: "applied", ts: at, source: app, itemId: "td2", kind: "todo.set", file: todosFile, status: "done" },
      { v: 1, eventId: "a2", type: "applied", ts: at, source: app, itemId: "td1", kind: "todo.delete", file: todosFile },
    ]);
    const derived = listDerivedItems(db, "alpha");
    expect(derivedFromOf(derived, "td2", todo("Book a room"))).toEqual(fromMeeting);
    expect(derived.has("td1")).toBe(false);
  });

  test("a wish the writer adds reads as PA's through the real parser, review lines and repeated details included", () => {
    const db = setup();
    indexLogEvents(db, "alpha", [
      { v: 1, eventId: "d2", type: "applied", ts: at, storedEventId: "e-thread", source: thread, itemId: "wish1111", kind: "wish.detail", file: wishesFile, text: "Council: none" },
      { v: 1, eventId: "d3", type: "applied", ts: at, storedEventId: "e-thread", source: thread, itemId: "wish1111", kind: "wish.detail", file: wishesFile, text: "Follow the OS setting" },
    ]);
    const written = applyItemsToWishFile(
      "",
      [
        { id: "wish1111", kind: "wish.add", file: wishesFile, text: "Dark mode toggle" },
        { id: "wish1111", kind: "wish.detail", file: wishesFile, text: "Follow the OS setting" },
        { id: "wish1111", kind: "wish.detail", file: wishesFile, text: "Council: none" },
        { id: "wish1111", kind: "wish.detail", file: wishesFile, text: "Follow the OS setting" },
      ],
      { source: thread },
    ).content;
    const [parsed] = parseWishes(written).sections.flatMap((section) => section.wishes);
    const check = (markdown: string): DerivedCheck => {
      const [current] = parseWishes(markdown).sections.flatMap((section) => section.wishes);
      return { kind: "wish", text: parseTrailingMarker(current!.textMd).text, note: current!.note, detailMd: current!.detailMd };
    };
    const derived = listDerivedItems(db, "alpha");
    expect(parsed).toBeDefined();
    expect(derivedFromOf(derived, "wish1111", check(written))).toEqual(fromThread);
    expect(derivedFromOf(derived, "wish1111", check(written.replace("Dark mode toggle", "Dark theme toggle")))).toBeNull();
  });
});
