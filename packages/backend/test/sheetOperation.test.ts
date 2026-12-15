import { expect, test } from "bun:test";
import { adoptTodosText } from "../src/todos/adopt";
import { adoptWishesText } from "../src/automations/wishesAdopt";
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

test("stamping must preserve parsed row positions before recording history", () => {
  for (const submitted of [b, "\n" + b]) {
    expect(() => workChanges("todo", "", "# Heading\n\n" + b, { submitted })).toThrow("unparseable");
  }
  expect(() => workChanges("todo", "", b, { submitted: a })).toThrow("unparseable");
});

test("saved markers identify each changed item once across sheet operations", () => {
  const one = "- [ ] One <!-- pa id=aaaa -->";
  const list = one + "\n" + b;
  const merge = { lines: [1, 2], title: "Together" };
  const wish = "- ⬜ One <!-- pa id=aaaa -->";
  const duplicates = wish + "\n" + wish + "\n- ⬜ Other <!-- pa id=cccc -->";
  const cases: Array<[string, "todo" | "wish", string, string, string[], Parameters<typeof workChanges>[3]?]> = [
    ["adopt", "todo", "- [ ] One", one, [], { submitted: "- [ ] One" }],
    ["unchanged copies", "wish", duplicates, duplicates.replace("⬜ Other", "✅ Other"), ["cccc:set"]],
    ["rename", "todo", "- [ ] Old", one, ["aaaa:set"], { submitted: "- [ ] One" }],
    ["hard break", "todo", "", one + "  ", ["aaaa:add"], { submitted: "- [ ] One  " }],
    ["multiline", "wish", "", wish + "\n  continued", ["aaaa:add"], { submitted: "- ⬜ One\n  continued" }],
    ["note", "todo", one, one + "\n  - Note: example", ["aaaa:set"]],
    ["re-create", "todo", one, one.replace("aaaa", "cccc"), ["aaaa:delete", "cccc:add"]],
    ["rekey duplicate", "todo", "", list, ["aaaa:add", "bbbb:add"], { submitted: list.replace("bbbb", "aaaa") }],
    ["move", "todo", list, applySheetOperation(list, "todos", move), ["aaaa:meta"], { op: move }],
    ["merge", "todo", list, applySheetOperation(list, "todos", merge), ["bbbb:delete", "aaaa:set"], { op: merge }],
    ["batch", "todo", one, one.replace("[ ]", "[x]") + "\n  - detail\n" + b, ["aaaa:set", "bbbb:add"]],
  ];
  for (const [label, kind, before, after, expected, options] of cases) {
    const changes = workChanges(kind, before, after, options);
    expect(changes.map(r => r.itemId + ":" + r.action), label).toEqual(expected);
    for (const row of changes) {
      const marker = "id=" + row.itemId;
      expect(after.split(marker).length - 1, label).toBe(row.action === "delete" ? 0 : 1);
      if (row.action === "delete") expect(before).toContain(marker);
      expect(new Set(row.changes.map(c => c.field)).size, label).toBe(row.changes.length);
      if (label === "batch" && row.action === "set") expect(row.changes).toEqual([
        { field: "status", before: "open", after: "done" },
        { field: "details", before: null, after: "- detail" },
      ]);
    }
    expect(workChanges(kind, after, after), label).toEqual([]);
  }
});

test("adoption leaves nested relationships unchanged in both sheet and item saves", () => {
  const before = "- [ ] Parent\n  - [ ] One\n  - [ ] Two\n- [ ] Other";
  const submitted = before.replace("Other", "Edited");
  const saved = adoptTodosText(submitted).content;
  expect(workChanges("todo", before, saved, { submitted }).map(row => row.text)).toEqual(["Edited"]);
  const edited = adoptTodosText(before.replace("One", "First")).content;
  expect(workChanges("todo", before, edited, { target: { type: "set", line: 2 } })[0]?.changes)
    .toEqual([{ field: "text", before: "One", after: "First" }]);
  const moved = saved.replace("  - [ ] One", "- [ ] One");
  expect(workChanges("todo", saved, moved)[0]?.changes[0]?.field).toBe("parent");
});

test("inserting and renaming unmarked rows together does not guess a rename", () => {
  const submitted = "- [ ] New\n- [ ] Renamed";
  const saved = adoptTodosText(submitted).content;
  expect(workChanges("todo", "- [ ] Old", saved, { submitted }).map(c => c.action)).toEqual(["delete", "add", "add"]);
});

test("copies and adoption-only moves never delete or move a surviving ID", () => {
  const copy = b.replace("Two", "Copy");
  const removed = workChanges("todo", b + "\n" + copy, b);
  expect(removed).toMatchObject([{ action: "delete", text: "Copy" }]);
  expect(removed[0]?.itemId).toStartWith("deleted-");
  expect(workChanges("todo", b + "\n" + copy, "").filter(row => row.itemId === "bbbb")).toHaveLength(1);
  const list = a + "\n" + b;
  expect(workChanges("todo", list, list, { op: { ...move, position: "before" } })).toEqual([]);
});

test("a paragraph wish keeps the saved ID and an unstamped row never invents a live ID", () => {
  const submitted = "## Wishes\n\n⬜ New task\n";
  const saved = adoptWishesText(submitted).content;
  const changes = workChanges("wish", "", saved, { submitted });
  expect(changes).toHaveLength(1);
  expect(saved).toContain("id=" + changes[0]!.itemId);
  expect(adoptWishesText(saved).content).toBe(saved);
  expect(workChanges("wish", "", submitted)).toEqual([]);
});

test("loose lists keep blank lines on adjacent no-op moves", () => {
  const list = a + "\r\n\r\n" + b;
  expect(applySheetOperation(list, "todos", { ...move, position: "before" })).toBe(list);
  expect(applySheetOperation(list, "todos", { ...move, id: "bbbb", anchor: "aaaa" })).toBe(list);
});

test("rekeying a copied parent does not move its child", () => {
  const before = "- [ ] Parent <!-- pa id=copy1111 -->\n  - [ ] Child <!-- pa id=child111 -->";
  const saved = adoptTodosText(before, { otherFileIds: new Set(["copy1111"]) }).content;
  expect(saved).not.toContain("copy1111");
  expect(workChanges("todo", before, saved, { submitted: before })).toEqual([]);
});

test("emphasized status paragraphs get history IDs without claiming bullet editability", () => {
  const before = "## Wishes\n\n**🟡 bold lead**\n";
  const saved = adoptWishesText(before).content;
  expect(workChanges("wish", "", saved, { submitted: before })).toMatchObject([{ status: "partly" }]);
  expect(adoptWishesText(saved).content).toBe(saved);
});

test("only the pre-edit owner can retain a duplicated marker", () => {
  for (const kind of ["todo", "wish"] as const) {
    const adopt = kind === "todo" ? adoptTodosText : adoptWishesText;
    const owner = `- ${kind === "todo" ? "[ ]" : "⬜"} Original <!-- pa id=orig0001 -->\n`;
    const copy = owner.replace("Original", "Copy");
    const before = copy + owner;
    const isIndexedOwner = (_: string, text: string) => text === "Original" ? "owner" as const : "text_mismatch" as const;
    const deleted = workChanges(kind, before, "", { isIndexedOwner });
    expect(deleted.find(r => r.itemId === "orig0001")?.text).toBe("Original");
    expect(deleted.find(r => r.text === "Copy")?.itemId).toStartWith("deleted-");
    for (const submitted of [copy, owner, before.replace("Original", "Edited")]) {
      const saved = adopt(submitted, { before, isIndexedOwner }).content;
      expect(saved).not.toContain("Copy <!-- pa id=orig0001");
      const changes = workChanges(kind, before, saved, { submitted, isIndexedOwner });
      if (submitted === copy) {
        expect(saved).not.toContain("orig0001");
        expect(changes).toMatchObject([{ itemId: "orig0001", action: "delete", text: "Original" }]);
      } else if (submitted === owner) {
        expect(saved).toBe(owner);
        expect(changes[0]?.itemId).toStartWith("deleted-");
      } else {
        expect(saved).toContain("Edited <!-- pa id=orig0001");
        expect(changes).toMatchObject([{ itemId: "orig0001", action: "set", text: "Edited" }]);
      }
    }
  }
});

test("non-adjacent moves preserve loose list separators", () => {
  const first = "- [ ] One <!-- pa id=aaaa -->";
  const third = "- [ ] Three <!-- pa id=dddd -->";
  const list = [first, b, third].join("\n\n");
  expect(applySheetOperation(list, "todos", { ...move, anchor: "dddd" })).toBe([b, third, first].join("\n\n"));
});

test("renaming the indexed owner to its copy's title changes only the title", () => {
  for (const kind of ["todo", "wish"] as const) {
    const adopt = kind === "todo" ? adoptTodosText : adoptWishesText;
    const before = `- ${kind === "todo" ? "[/]" : "🟡"} Original <!-- pa id=orig0001 -->\n- ${kind === "todo" ? "[ ]" : "⬜"} Copy <!-- pa id=orig0001 -->`;
    const submitted = before.replace("Original", "Copy");
    const saved = adopt(submitted, {
      before, isIndexedOwner: (_, text) => text === "Original" ? "owner" : "text_mismatch",
    }).content;
    expect(saved.split("\n")[0]).toContain("id=orig0001");
    expect(workChanges(kind, before, saved, { submitted })).toMatchObject([
      { itemId: "orig0001", changes: [{ field: "text", before: "Original", after: "Copy" }] },
    ]);
  }
});

test("a deletion cannot hide a swap with an item still on its original line", () => {
  const x = "- [ ] X <!-- pa id=xxxx -->";
  const one = "- [ ] One <!-- pa id=aaaa -->";
  for (const [before, after] of [[[x, one, b], [b, one]], [[b, one], [x, one, b]]] as const) {
    const rows = workChanges("todo", before.join("\n"), after.join("\n"));
    expect(rows.filter(r => r.action === "meta")).toMatchObject([{ itemId: "bbbb", changes: [{ field: "order" }] }]);
  }
});
