import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TodoEditSchema, WishEditSchema, type TodoEdit } from "@pa/shared";
import {
  cleanWaitOnName, formatPaMarker, legacyWaitOn, manualFields, markerWaitOn, parseTrailingMarker, waitOnTokenValue,
  withMarkerTokens, withoutLegacyWaitOn,
} from "../src/core/markers";
import { mergeItems } from "../src/core/mergeItems";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { titleKey } from "../src/core/setAside";
import { parseTodos, todosRevision } from "../src/todos/todos";
import { writeTodoEdit } from "../src/todos/todosEdit";

const roundTrip = (name: string) =>
  markerWaitOn(parseTrailingMarker(`- x ${formatPaMarker("abcd1234", { extraTokens: [`waitOn=${waitOnTokenValue(name)}`] })}`).marker);

test("a waitOn name survives the marker whatever it contains", () => {
  for (const name of ["Finance", "finance team", "Ana--Lena", "?", "a<b>c", "Zoë & co"]) expect(roundTrip(name)).toBe(name);
  expect(roundTrip("  ")).toBe("");
  expect(roundTrip(` ${"x".repeat(100)} `)).toBe("x".repeat(80));
});

test("only a user's waitOn change protects a meeting row", () => {
  const marker = (tokens: string[]) => parseTrailingMarker(`- x ${formatPaMarker("abcd1234", { noteId: 7, extraTokens: tokens })}`).marker;
  expect(manualFields(marker(["waitOn=Finance"]))).toBe(false);
  expect(manualFields(marker(withMarkerTokens(["waitOn=Finance"], { waitingOn: null }, true)))).toBe(true);
  expect(withMarkerTokens(["waitOn=Finance"], { waitingOn: "Finance" }, true)).toEqual(["waitOn=Finance"]);
});

test("an edit may not wait for the user and on someone else at once", () => {
  const todo = { type: "set", line: 1, current: "x", waitingOnUser: true, waitingOn: "Finance" };
  expect(TodoEditSchema.safeParse(todo).success).toBe(false);
  expect(TodoEditSchema.safeParse({ ...todo, waitingOn: null }).success).toBe(true);
  expect(WishEditSchema.safeParse({ type: "set", line: 1, textMd: "x", waitingOnUser: true, waitingOn: "" }).success).toBe(false);
  expect(TodoEditSchema.safeParse({ type: "set", line: 1, current: "x", waitingOn: "x".repeat(81) }).success).toBe(false);
  for (const name of ["a\u0000b", "a\uFFFD", "a\ud800"])
    expect(TodoEditSchema.safeParse({ type: "set", line: 1, current: "x", waitingOn: name }).success).toBe(false);
});

test("an older [waiting on …] tag reads as waiting on, but a Markdown link does not", () => {
  expect(legacyWaitOn("[waiting on Ana] Review")).toBe("Ana");
  expect(legacyWaitOn("[waiting on] Review")).toBe("");
  expect(legacyWaitOn("See [waiting on Ana](https://example.test) notes")).toBeUndefined();
  for (const text of ["[waiting on-call] Review", "[waiting on: Ana] Review", "Review [waiting on Ana] the PRs", "[waiting on Ana]", "[waiting on Ana][ref] notes", "Document `[waiting on Ana]` syntax"]) {
    expect(legacyWaitOn(text)).toBeUndefined();
    expect(withoutLegacyWaitOn(text)).toBe(text);
  }
  expect(withoutLegacyWaitOn("[waiting on Ana]  Review the PRs")).toBe("Review the PRs");
  expect(titleKey("[waiting on Ana] Review the PRs")).toBe(titleKey("Review the PRs"));
  expect(cleanWaitOnName(`${"a".repeat(78)}😀`)).toBe("a".repeat(78) + "😀");
  expect(cleanWaitOnName(`${"a".repeat(79)}😀`)).toBe("a".repeat(79));
  expect(cleanWaitOnName("Ana\u0000\uFFFDBo")).toBe("Ana Bo");
  expect(markerWaitOn(parseTrailingMarker("- x <!-- pa id=abcd1234 waitOn=Ana%00Bo -->").marker)).toBe("Ana Bo");
  expect(cleanWaitOnName(`${"a".repeat(79)}\ud83d`)).toBe("a".repeat(79));
  expect(() => waitOnTokenValue(`${"a".repeat(79)}\ud83d`)).not.toThrow();
});

test("a waiting edit retires an older tag as a metadata change, whoever sends it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-wait-on-"));
  try {
    const path = join(dir, "todos.md");
    const legacy = "- [ ] [waiting on Ana] Review the PRs <!-- pa id=abcd1234 n=7 -->\n";
    const kinds: string[] = [];
    const write = (before: string, edit: TodoEdit) => {
      writeFileSync(path, before);
      expect(writeTodoEdit(path, path, todosRevision(path, before), edit, () => {}, { onApplied: (info) => kinds.push(info.kind) })).toBe("ok");
      return readFileSync(path, "utf8");
    };
    const current = "[waiting on Ana] Review the PRs";
    expect(write(legacy, { type: "set", line: 1, current, waitingOn: null })).toBe("- [ ] Review the PRs <!-- pa id=abcd1234 n=7 -->\n");
    expect(write(legacy, { type: "set", line: 1, current, waitingOnUser: true })).toContain("- [ ] Review the PRs <!-- pa id=abcd1234 n=7 waiting=1");
    expect(parseTodos(readFileSync(path, "utf8"), () => null)[0]?.waitingOn).toBeUndefined();
    expect(write(legacy, { type: "set", line: 1, current, waitingOn: "Bo" })).toBe("- [ ] Review the PRs <!-- pa id=abcd1234 n=7 waitOn=Bo waitOnEdit=1 -->\n");
    write(legacy, { type: "set", line: 1, current, text: "Review the PRs" });
    const mine = "- [ ] [waiting on Ana] Review the PRs <!-- pa id=abcd1234 waiting=1 -->\n";
    write(mine, { type: "set", line: 1, current, waitingOnUser: false });
    const revived = parseTodos(readFileSync(path, "utf8"), () => null)[0];
    expect([revived?.text, revived?.waitingOnUser, revived?.waitingOn]).toEqual(["Review the PRs", undefined, undefined]);
    expect(kinds).toEqual(["todo.meta", "todo.meta", "todo.meta", "todo.set", "todo.meta"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("merging older to-dos keeps the waiting they agree on and refuses ones that differ", () => {
  const same = "- [ ] [waiting on Ana] Review <!-- pa id=aaaa1111 -->\n- [ ] [waiting on Ana] Approve <!-- pa id=bbbb2222 -->\n";
  const merged = mergeItems(same, "todos", { lines: [1, 2], title: "Review and approve" });
  expect(parseTodos(merged, () => null)[0]).toMatchObject({ text: "Review and approve", waitingOn: "Ana" });
  const differ = same.replace("[waiting on Ana] Approve", "[waiting on Bo] Approve");
  expect(() => mergeItems(differ, "todos", { lines: [1, 2], title: "Review and approve" })).toThrow();
});

test("an unmarked older to-do can stop waiting, and a new wait drops a snooze that already ran out", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-wait-on-"));
  try {
    const path = join(dir, "todos.md");
    const adopt = { projectRoot: dir, projectId: "test", allowedRoots: [dir], relPath: "todos.md", adoptOthers: false };
    const write = (before: string, edit: TodoEdit) => {
      writeFileSync(path, before);
      expect(writeTodoEdit(path, path, todosRevision(path, before), edit, () => {}, { adopt })).toBe("ok");
      return parseTodos(readFileSync(path, "utf8"), () => null)[0]!;
    };
    const cleared = write("- [ ] [waiting on Ana] Review the PRs\n- [ ] Other\n", { type: "set", line: 1, current: "[waiting on Ana] Review the PRs", waitingOn: null });
    expect(cleared.text).toBe("Review the PRs");
    expect(cleared.waitingOn).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("- [ ] Review the PRs\n- [ ] Other\n");
    const due = "- [ ] Sign <!-- pa id=abcd1234 snooze=2020-01-01T00:00:00Z waitOn=Ana -->\n";
    expect(write(due, { type: "set", line: 1, current: "Sign", waitingOn: "Anna" })).toMatchObject({ waitingOn: "Anna", snoozedUntil: "2020-01-01T00:00:00Z" });
    const past = "- [ ] Sign <!-- pa id=abcd1234 snooze=2020-01-01T00:00:00Z -->\n";
    expect(write(past, { type: "set", line: 1, current: "Sign", waitingOn: "Ana" })).toMatchObject({ waitingOn: "Ana" });
    expect(readFileSync(path, "utf8")).toBe("- [ ] Sign <!-- pa id=abcd1234 waitOn=Ana -->\n");
    const future = "- [ ] Sign <!-- pa id=abcd1234 snooze=2099-01-01T00:00:00Z -->\n";
    expect(write(future, { type: "set", line: 1, current: "Sign", waitingOn: "Ana" })).toMatchObject({ waitingOn: "Ana", snoozedUntil: "2099-01-01T00:00:00Z" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waiting for you and waiting on someone never both show on older items", () => {
  const todo = parseTodos("- [ ] [waiting on Ana] Review <!-- pa id=abcd1234 waiting=1 -->\n", () => null)[0];
  expect([todo?.waitingOnUser, todo?.waitingOn]).toEqual([true, undefined]);
  const wish = parseWishes("## Waiting on you\n\n- ⬜ Export <!-- pa id=wish0001 waitOn=IT -->\n").sections.flatMap((s) => s.wishes)[0];
  expect(wish).toMatchObject({ waitingOnUser: false, waitingOn: "IT" });
});
