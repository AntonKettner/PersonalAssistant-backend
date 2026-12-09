import { describe, expect, test } from "bun:test";
import { listTodos, parseTodos, sqliteUtcToIso } from "../src/todos/todos";

const meetings = new Map([[52, { title: "Weekly NMC", createdAt: "2026-12-01T10:01:21Z" }]]);
const meeting = (id: number) => meetings.get(id) ?? null;

describe("todos", () => {
  test("parses task lines with their meeting and skips fenced code", () => {
    const items = parseTodos([
      "# Todos",
      "- [ ] Deploy to Testing by 2026-12-02 <!-- pa:n52 -->",
      "- [x] Rotate keys <!-- pa:n52 -->",
      "- [ ] Written by hand",
      "  - [ ] indented, which the pipeline never writes",
      "- [ ] Corrupt marker <!-- pa:n99999999999999999999 -->",
      "- [ ] From a meeting PA no longer knows <!-- pa:n9 -->",
      "```",
      "- [ ] not a task",
      "```",
      "- [ ]  ",
    ].join("\n"), meeting);
    expect(items).toEqual([
      { id: "2:Deploy to Testing by 2026-12-02", line: 2, text: "Deploy to Testing by 2026-12-02", status: "open", done: false,
        note: null, linkedWishIds: [], wishCoverage: "full",
        source: { noteId: 52, title: "Weekly NMC", createdAt: "2026-12-01T10:01:21Z" } },
      { id: "3:Rotate keys", line: 3, text: "Rotate keys", status: "done", done: true,
        note: null, linkedWishIds: [], wishCoverage: "full",
        source: { noteId: 52, title: "Weekly NMC", createdAt: "2026-12-01T10:01:21Z" } },
      { id: "4:Written by hand", line: 4, text: "Written by hand", status: "open", done: false,
        note: null, linkedWishIds: [], wishCoverage: "full", source: null },
      { id: "5:indented, which the pipeline never writes", line: 5, text: "indented, which the pipeline never writes", status: "open", done: false,
        note: null, linkedWishIds: [], wishCoverage: "full", source: null },
      { id: "6:Corrupt marker <!-- pa:n99999999999999999999 -->", line: 6, text: "Corrupt marker <!-- pa:n99999999999999999999 -->",
        status: "open", done: false, note: null, linkedWishIds: [], wishCoverage: "full", source: null },
      { id: "7:From a meeting PA no longer knows", line: 7, text: "From a meeting PA no longer knows", status: "open", done: false,
        note: null, linkedWishIds: [], wishCoverage: "full",
        source: { noteId: 9, title: null, createdAt: null } },
    ]);
  });

  test("an unclosed fence makes the file unreadable, as it does for the pipeline", () => {
    expect(() => parseTodos("- [ ] Real\n```\n- [ ] Example\n", meeting)).toThrow();
  });

  test("every task sharing a raw marker ID receives a fallback ID", () => {
    const items = parseTodos([
      "- [ ] Original <!-- pa id=repeat n=52 -->",
      "- [x] Copy <!-- pa id=repeat n=9 -->",
      "- [ ] Unique <!-- pa id=unique n=52 -->",
    ].join("\n"), meeting);
    expect(items.map((item) => item.id)).toEqual(["1:Original", "2:Copy", "unique"]);
  });

  test("reports missing and unreadable files instead of throwing", () => {
    const projects = [
      { projectId: "a", name: "A", root: "/r/a", todosPath: ".todos/README.md" },
      { projectId: "b", name: "B", root: "/r/b", todosPath: ".todos/README.md" },
      { projectId: "c", name: "C", root: "/r/c", todosPath: "../escape.md" },
      { projectId: "d", name: "D", root: "/r/d", todosPath: ".todos/README.md" },
    ];
    const result = listTodos([...projects, { projectId: "e", name: "E", root: "/r/e", todosPath: ".todos/README.md" }], {
      target: ({ root, todosPath }) => {
        const path = `${root}/${todosPath}`;
        if (todosPath.startsWith("..")) throw new Error("outside");
        return { path, redirected: root === "/r/e" };
      },
      read: (path) => {
        if (path.startsWith("/r/d/")) throw new Error("Todos file is too large");
        return path.startsWith("/r/a/") || path.startsWith("/r/e/") ? { text: "- [ ] One <!-- pa:n52 -->\n", editable: true } : undefined;
      },
      meeting,
    });
    expect(result.map(({ state, items, editable }) => [state, items.length, editable])).toEqual(
      [["ready", 1, true], ["missing", 0, false], ["unreadable", 0, false], ["unreadable", 0, false], ["ready", 1, false]]);
  });

  test("turns SQLite UTC times into instants", () => {
    expect(sqliteUtcToIso("2026-12-01 10:01:21")).toBe("2026-12-01T10:01:21Z");
    expect(sqliteUtcToIso(null)).toBeNull();
  });
});
