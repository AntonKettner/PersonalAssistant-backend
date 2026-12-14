import { expect, test } from "bun:test";
import { mergeItems, wishAliases } from "../src/core/mergeItems";
import { parseTodos } from "../src/todos/todos";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { writeTodosFile } from "../src/todos/todosFile";
import { todosRevision } from "../src/todos/todos";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("wish merge preserves detail, aliases across repeated merges, status and source", () => {
  const raw =
    "# Wishes\n\n- ⬜ Alpha <!-- pa id=aaaa -->\n  - First\n- ✅ Beta <!-- pa id=bbbb cat=app -->\n  - Second\n- ⬜ Gamma <!-- pa id=cccc -->\n";
  const merged = mergeItems(raw, "wishes", { lines: [3, 5] });
  expect(merged).toContain(
    "🟡 Alpha · Beta <!-- pa id=aaaa cat=app merged=bbbb -->\n  - First\n  - Second",
  );
  const next = mergeItems(merged, "wishes", { lines: [6, 3] });
  const rows = parseWishes(next).sections.flatMap((s) => s.wishes);
  expect(rows).toHaveLength(1);
  expect(wishAliases(rows)).toEqual(
    new Map([
      ["aaaa", "cccc"],
      ["bbbb", "cccc"],
    ]),
  );
  const source = mergeItems(
    "- ⬜ A <!-- pa id=aaaa -->\n\nFrom [Topic](<https://app.t3.codes/threads/proj/thread>)\n\n- ⬜ B <!-- pa id=bbbb -->\n",
    "wishes",
    { lines: [1, 5] },
  );
  expect(parseWishes(source).sections[0]?.wishes[0]?.sources[0]?.threadId).toBe(
    "thread",
  );
});

test("todo merge is revision guarded and keeps notes, links, meetings, CRLF and unrelated lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-"));
  try {
    const path = join(dir, "list.md");
    const raw =
      "\uFEFF- [x] Call <!-- pa id=aaaa n=12 w=wish1 -->\r\n  - Note: Today\r\n- [ ] Other\r\n- [ ] Call <!-- pa id=bbbb n=15 w=wish2,wish1 cov=partial -->\r\n  - Note: Here\r\n";
    writeFileSync(path, raw);
    const apply = (revision: string) =>
      writeTodosFile(path, path, revision, { lines: [1, 4] }, () => {});
    expect(apply("stale")).toEqual({ ok: false, error: "stale" });
    expect(readFileSync(path, "utf8")).toBe(raw);
    expect(apply(todosRevision(path, raw)).ok).toBe(true);
    const saved = readFileSync(path, "utf8");
    expect(saved).toMatch(/\r\n- \[ \] Other <!-- pa id=[0-9a-f]{8} -->\r\n$/);
    expect(saved).toStartWith("\uFEFF- [/] Call");
    expect(parseTodos(saved, () => null)[0]).toMatchObject({
      note: "Today · Here",
      linkedWishIds: ["wish1", "wish2"],
      wishCoverage: "partial",
      source: { noteId: 12 },
      otherSources: [{ noteId: 15, title: null, createdAt: null }],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuse duplicate, missing, nested and conflicting targets", () => {
  expect(() =>
    mergeItems("- ⬜ A\n- ⬜ B\n- ⬜ C\n- ⬜ D", "wishes", { lines: [1, 2] }),
  ).toThrow();
  for (const lines of [
    [1, 1],
    [1, 3],
    [1, 2],
  ])
    expect(() =>
      mergeItems("- [ ] A\n  - [ ] B\n", "todos", { lines }),
    ).toThrow();
  expect(() =>
    mergeItems(
      "- ⬜ A <!-- pa id=aaaa cat=app -->\n- ⬜ B <!-- pa id=bbbb cat=infra -->",
      "wishes",
      { lines: [1, 2] },
    ),
  ).toThrow();
});

test("AI titles preserve exact originals before punctuation dedup and keep one todo note", () => {
  const selection = { lines: [1, 3], title: "New title" };
  const todo = mergeItems(
    "- [ ] Call!\n  - Note: Today\n- [x] Call\n",
    "todos",
    selection,
  );
  expect(parseTodos(todo, () => null)[0]).toMatchObject({
    text: "New title",
    note: "Today · Call! · Call",
  });
  const wish = mergeItems(
    "- ⬜ Call! <!-- pa id=aaaa -->\n  - Detail\n- ✅ Call <!-- pa id=bbbb -->\n",
    "wishes",
    selection,
  );
  expect(wish).toContain("🟡 New title");
  expect(wish).toContain("  - Detail\n  - Call! · Call");
  expect(
    mergeItems("- [ ] A\n- [ ] B", "todos", { lines: [1, 2], title: "A" }),
  ).toEndWith("  - Note: B");
});
test("reject unsafe merge titles", () => {
  for (const title of [
    "",
    " x",
    "x ",
    "x".repeat(401),
    "a\nb",
    "a\rb",
    "a\0b",
    "a\u2028b",
    "<b",
    "a>",
    "<!-- pa -->",
    "- x",
    "* x",
    "+ x",
    "1. x",
    "[x] x",
    "[/] x",
    "[-] x",
    "[ ] x",
    "✅ Done",
    "⏸️ Wait",
    "🔁 Again",
    "🟡 Part",
    "⬜ Open",
  ]) {
    expect(() =>
      mergeItems("- [ ] A\n- [ ] B", "todos", { lines: [1, 2], title }),
    ).toThrow();
  }
});
