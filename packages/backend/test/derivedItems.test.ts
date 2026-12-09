import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { derivedWishFrom } from "../src/automations/chatWishes";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { derivedTodoFrom, indexLogEvents, listDerivedItems, type DerivedTodoCheck } from "../src/core/activityIndex";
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
  });

  test("a wish reads as PA's through the real writer and parser, with repeated details and review lines", () => {
    const written = listDerivedItems(setup(), "alpha").get(wishId);
    if (written?.kind !== "wish") throw new Error("wish not derived");
    const file = writtenFile();
    expect(derivedWishFrom(wishId, written, wishOf(file))).toEqual(fromThread);
    const edits = [
      file.replace("Dark mode toggle", "Dark theme toggle"),
      file.replace("Follow the OS setting", "Follow the system setting"),
      file.replace("  - Follow the OS setting\n", "  - Follow the OS setting\n  - Follow the OS setting\n"),
      file.replace("  - Follow the OS setting\n", "  - Follow the OS setting\n  > my quote\n"),
      file.replace("  - Follow the OS setting\n", "  - Follow the OS setting\n  - Note: mine\n"),
    ];
    for (const edited of edits) {
      expect(edited).not.toBe(file);
      expect(derivedWishFrom(wishId, written, wishOf(edited))).toBeNull();
    }
  });
});
