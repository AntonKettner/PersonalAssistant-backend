import { expect, test } from "bun:test";
import { applyWishEdit } from "../src/automations/wishesEdit";
import { computeDerivedWishStatus, computeEffectiveWishStatus, parseWishes } from "../src/automations/wishesMarkdown";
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
