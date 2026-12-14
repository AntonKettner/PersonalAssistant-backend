import { expect, test } from "bun:test";
import { applySheetOperation, SheetOperationSchema } from "../src/core/sheetOperation";
import { workChanges } from "../src/core/workChanges";

const a = "- [ ] One <!-- pa id=aaaa -->\r\n  - Note: example\r\n  - [ ] Child <!-- pa id=cccc -->";
const b = "- [ ] Two <!-- pa id=bbbb -->";
const move = { action: "move", id: "aaaa", anchor: "bbbb", position: "after" } as const;

test("reordering preserves subtrees, IDs, BOM and line endings, including an unterminated last row", () => {
  const before = `\uFEFF${a}\r\n${b}`;
  const after = applySheetOperation(before, "todos", move);
  expect(after).toBe(`\uFEFF${b}\r\n${a}`);
  expect(applySheetOperation(after, "todos", { ...move, position: "before" })).toBe(before);
  expect(applySheetOperation(after, "todos", move)).toBe(after);
  expect(() => applySheetOperation(before, "todos", { ...move, id: "cccc" })).toThrow();
  expect(() => applySheetOperation(`${a}\n## Another list\n${b}`, "todos", move)).toThrow();
  expect(() => applySheetOperation(`${a}\n${b}\n${b}`, "todos", move)).toThrow();
});

test("appending a sub-point rejects reserved notes, markup that changes structure and marker injection", () => {
  const op = { action: "add_sub", id: "aaaa", text: "More detail" } as const;
  const wish = "- ⬜ Title <!-- pa id=aaaa -->";
  expect(applySheetOperation(wish, "wishes", op)).toBe(wish + "\n  - More detail");
  expect(() => applySheetOperation(wish, "wishes", { ...op, text: "Note: reserved" })).toThrow();
  expect(() => applySheetOperation(wish, "wishes", { ...op, text: "# Heading" })).toThrow();
  expect(() => applySheetOperation(a, "todos", op)).toThrow();
  for (const text of ["x\n- more", "x <!-- pa id=abcd -->"]) {
    expect(SheetOperationSchema.safeParse({ ...op, text }).success).toBe(false);
  }
});

test("moving one row past its siblings records an order change for that row only", () => {
  const list = ["a", "b", "c", "d"].map(id => `- [ ] Task ${id} <!-- pa id=${id.repeat(4)} -->`).join("\n") + "\n";
  const moved = applySheetOperation(list, "todos", { action: "move", id: "aaaa", anchor: "dddd", position: "after" });
  const rows = workChanges("todo", list, moved);
  expect(rows.map(r => [r.itemId, r.changes.map(c => c.field)])).toEqual([["aaaa", ["order"]]]);
});
