import { spliceMarkerTokens } from "../src/core/markers";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, ProjectRouteSchema } from "@pa/shared";
import { expect, test } from "bun:test";
import { applyWishEdit } from "../src/automations/wishesEdit";
import { computeDerivedWishStatus, computeEffectiveWishStatus, parseWishes } from "../src/automations/wishesMarkdown";
import { isSetAside, isUserMarked } from "../src/core/setAside";
import { applyItemsToTodoFile, applyItemsToWishFile } from "../src/core/writer";
import { removeMeetingFiles } from "../src/ingest/openwhispr/executor";
import { parseTodoLines } from "../src/todos/parser";
import { applyTodoEdit } from "../src/todos/todosEdit";

const wishes = ["# Chat wishes", "", "## Core", "- ⏸️ Parked glyph wish", "- [-] Parked box wish", "- ⬜ Open wish", ""].join("\n");

test("wishes read ⏸️ and [-] as parked and count them apart", () => {
  const parsed = parseWishes(wishes);
  expect(parsed.sections[0]?.wishes.map((wish) => [wish.status, wish.textMd])).toEqual([
    ["parked", "Parked glyph wish"],
    ["parked", "Parked box wish"],
    ["open", "Open wish"],
  ]);
  expect(parsed.counts).toEqual({ open: 1, partly: 0, done: 0, parked: 2, none: 0 });
});

test("a wish edit writes parked in the line's own marker syntax and back", () => {
  const glyph = applyWishEdit(wishes, { type: "set", line: 6, textMd: "Open wish", status: "parked" });
  expect(glyph).toContain("- ⏸️ Open wish");
  const box = applyWishEdit(wishes, { type: "set", line: 5, textMd: "Parked box wish", status: "open" });
  expect(box).toContain("- [ ] Parked box wish");
  const unparked = applyWishEdit(wishes, { type: "set", line: 4, textMd: "Parked glyph wish", status: "open" });
  expect(unparked).toContain("- ⬜ Parked glyph wish");
});

test("a parked wish keeps its status over linked to-dos, and parked to-dos don't count toward a wish", () => {
  expect(computeEffectiveWishStatus("parked", "partly")).toBe("parked");
  expect(computeDerivedWishStatus([{ status: "parked", coverage: "full" }])).toBeNull();
  expect(
    computeDerivedWishStatus([
      { status: "done", coverage: "full" },
      { status: "parked", coverage: "full" },
    ]),
  ).toBe("done");
});

test("to-dos read [-] as parked and a status edit writes it", () => {
  const file = ["# To-dos", "", "- [ ] Rotate keys", "- [-] Old idea", ""].join("\n");
  expect(parseTodoLines(file, "t").tasks.map((task) => [task.status, task.done])).toEqual([
    ["open", false],
    ["parked", false],
  ]);
  const parked = applyTodoEdit(file, { type: "set", line: 3, current: "Rotate keys", status: "parked" });
  expect(parked).toContain("- [-] Rotate keys");
  const reopened = applyTodoEdit(file, { type: "set", line: 4, current: "Old idea", status: "open" });
  expect(reopened).toContain("- [ ] Old idea");
});

test("a wish snooze rewrites only its marker's snooze token, reads back, and clears", () => {
  const md = ["# Chat wishes", "", "## Core", "- ⬜ Later wish <!-- pa id=snz00001 n=7 -->", "- ⬜ Unmarked wish", ""].join("\n");
  const snoozed = applyWishEdit(md, { type: "set", line: 4, textMd: "Later wish", snoozedUntil: "2026-12-20T09:00:00.000Z" });
  expect(snoozed).toContain("- ⬜ Later wish <!-- pa id=snz00001 n=7 snooze=2026-12-20T09:00:00Z -->");
  expect(parseWishes(snoozed).sections[0]?.wishes[0]?.snoozedUntil).toBe("2026-12-20T09:00:00Z");
  const woken = applyWishEdit(snoozed, { type: "set", line: 4, textMd: "Later wish", snoozedUntil: null });
  expect(woken).toBe(md);
  expect(() => applyWishEdit(md, { type: "set", line: 5, textMd: "Unmarked wish", snoozedUntil: "2026-12-20T09:00:00Z" })).toThrow();
  expect(() => applyWishEdit(md, { type: "set", line: 4, textMd: "Later wish", status: "done", snoozedUntil: null })).toThrow();
});

test("one set-aside rule: parked, or not done and snoozed ahead; any snooze token or parking marks a user edit", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  expect(isSetAside({ status: "parked" }, now)).toBe(true);
  expect(isSetAside({ status: "open", snoozedUntil: "2026-12-13T00:00:00Z" }, now)).toBe(true);
  expect(isSetAside({ status: "open", snoozedUntil: "2026-12-11T00:00:00Z" }, now)).toBe(false);
  expect(isSetAside({ status: "done", snoozedUntil: "2026-12-13T00:00:00Z" }, now)).toBe(false);
  expect(isUserMarked({ status: "open", snoozedUntil: "2026-12-11T00:00:00Z" })).toBe(true);
  expect(isUserMarked({ status: "open" })).toBe(false);
});

test("a deferred extraction never completes a parked to-do or changes a set-aside wish", () => {
  const file = ".todos/todos.md";
  const todos = applyItemsToTodoFile("- [-] Old idea <!-- pa id=todo0001 -->\n", [{ id: "todo0001", kind: "todo.done", file, from: false }]);
  expect(todos.changed).toBe(false);
  expect(todos.results[0]).toMatchObject({ status: "skipped", reason: "set_aside" });
  const later = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const md = `- ⬜ Snoozed wish <!-- pa id=wish0001 snooze=${later} -->\n- ⏸️ Parked wish <!-- pa id=wish0002 -->\n`;
  const wishes = applyItemsToWishFile(md, [
    { id: "wish0001", kind: "wish.status", file: ".chat-wishes/wishes.md", from: "open", status: "done", quote: "q" },
    { id: "wish0002", kind: "wish.detail", file: ".chat-wishes/wishes.md", text: "More" },
  ]);
  expect(wishes.changed).toBe(false);
  expect(wishes.results.map((result) => result.reason)).toEqual(["set_aside", "set_aside"]);
});

test("a snooze never rewrites marker-like text outside the headline's own marker", () => {
  const md = ["- ⬜ Wish `code <!-- pa id=wish0001 -->", "  more` <!-- pa id=wish0001 -->", ""].join("\n");
  const wish = parseWishes(md).sections[0]?.wishes[0];
  expect(() => applyWishEdit(md, { type: "set", line: 1, textMd: wish!.textMd, snoozedUntil: "2026-12-20T09:00:00Z" })).toThrow();
});

test("write time keeps parked subtrees, snoozed wishes and set-aside titles safe from queued work", () => {
  const file = ".todos/todos.md";
  const todos = "- [-] Plan launch (Alex) <!-- pa id=todo0001 -->\n  - [ ] Book venue <!-- pa id=todo0002 -->\n";
  const done = applyItemsToTodoFile(todos, [{ id: "todo0002", kind: "todo.done", file, from: false }]);
  expect(done.results[0]).toMatchObject({ status: "skipped", reason: "set_aside" });
  const removed = applyItemsToTodoFile(todos, [], { removeIds: [{ itemId: "todo0002", expectedText: "Book venue" }] });
  expect(removed.skippedRemoveIds).toEqual(["todo0002"]);
  const added = applyItemsToTodoFile(todos, [{ id: "todo0003", kind: "todo.add", file, text: "Plan  launch (Alex)" }]);
  expect(added.results[0]).toMatchObject({ status: "skipped", reason: "set_aside" });
  const later = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const wishes = `## New\n\n- ⬜ Dark mode <!-- pa id=wish0001 snooze=${later} -->\n`;
  const wishFile = ".chat-wishes/wishes.md";
  expect(applyItemsToWishFile(wishes, [], { removeIds: [{ itemId: "wish0001", expectedText: "Dark mode" }] }).skippedRemoveIds).toEqual(["wish0001"]);
  const wishAdd = applyItemsToWishFile(wishes, [{ id: "wish0002", kind: "wish.add", file: wishFile, text: "dark mode ([thread](<t3-thread://abc>))" }]);
  expect(wishAdd.results[0]).toMatchObject({ status: "skipped", reason: "set_aside" });
});

test("moving a meeting away keeps the to-dos the user parked or snoozed, and those nested under them", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-parked-reroute-")));
  try {
    const projectRoot = join(root, "old-proj");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    const todosPath = join(projectRoot, ".todos", "README.md");
    writeFileSync(
      todosPath,
      [
        "- [ ] Plain task <!-- pa id=todo0001 n=42 -->",
        "- [-] Parked task <!-- pa id=todo0002 n=42 -->",
        "  - [ ] Nested task <!-- pa id=todo0003 n=42 -->",
        "- [ ] Snoozed task <!-- pa id=todo0004 n=42 snooze=2099-01-01T00:00:00Z -->",
        "",
      ].join("\n"),
    );
    const route = ProjectRouteSchema.parse({ id: "old-proj", root_path: projectRoot, notes_dir: ".meetings", raw_transcripts_dir: ".meetings/raw", todos_path: ".todos/README.md", timeline_path: ".meetings/timeline.md" });
    const owned = [["todo0001", "Plain task"], ["todo0002", "Parked task"], ["todo0003", "Nested task"], ["todo0004", "Snoozed task"]];
    removeMeetingFiles({
      noteId: 42,
      route,
      root: projectRoot,
      config: ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } }),
      ownership: { raw: "unused", note: "unused", timeline: null },
      ownedTodoItems: owned.map(([itemId, text]) => ({ itemId: itemId!, text: text!, fileRel: ".todos/README.md" })),
      homeDir: root,
      keepPaths: [],
    });
    expect(parseTodoLines(readFileSync(todosPath, "utf8")).tasks.map((task) => task.text)).toEqual(["Parked task", "Nested task", "Snoozed task"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("meeting refresh keeps explicit waiting choices, including off, for both kinds", () => {
  for (const value of ["0", "1"]) {
    const marker = `<!-- pa id=item0001 n=7 waiting=${value} -->`;
    const removal = { removeIds: [{ itemId: "item0001", expectedText: "Decide" }] };
    expect(applyItemsToTodoFile(`- [ ] Decide ${marker}\n`, [], removal).skippedRemoveIds).toEqual(["item0001"]);
    expect(applyItemsToWishFile(`- ⬜ Decide ${marker}\n`, [], removal).skippedRemoveIds).toEqual(["item0001"]);
  }
});

test("untargeted adds follow the heading even when every existing wish overrides it", () => {
  const md = "## Product\n- ⬜ Decide <!-- pa id=wish0001 waiting=1 -->\n## Waiting on you\n- ⬜ Done later <!-- pa id=wish0002 waiting=0 -->\n";
  const next = applyWishEdit(md, { type: "add", sectionLine: null, status: "open", text: "New" });
  expect(next.indexOf("New")).toBeLessThan(next.indexOf("## Waiting on you"));
  expect(parseWishes(next).sections[0]?.wishes[1]?.waitingOnUser).toBe(false);
});

test("meeting refresh replaces automatic fields until the user changes them", () => {
  const original = "<!-- pa id=item0001 n=7 waiting=auto cat=app -->";
  const removal = { removeIds: [{ itemId: "item0001", expectedText: "Decide" }] };
  for (const [marker, kept] of [
    [original, false],
    [spliceMarkerTokens(original, { waitingOnUser: false }), true],
    [spliceMarkerTokens(original, { category: null }), true],
    [spliceMarkerTokens(original, { category: "people" }), true],
  ] as const) {
    const wish = `- ⬜ Decide ${marker}\n`;
    expect(parseWishes(wish).sections[0]?.wishes[0]?.waitingOnUser).toBe(!marker.includes("waiting=0"));
    expect(applyItemsToWishFile(wish, [], removal).removedIds).toEqual(kept ? [] : ["item0001"]);
    expect(applyItemsToTodoFile(`- [ ] Decide ${marker}\n`, [], removal).removedIds).toEqual(kept ? [] : ["item0001"]);
  }
});
