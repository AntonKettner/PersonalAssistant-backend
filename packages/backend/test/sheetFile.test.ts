import { describe, expect, test } from "bun:test";
import { wishFileChanges } from "../src/automations/wishesEdit";
import { assertSheetText, diffSheetItems, inFileStyle, prepareSheetText, SheetWriteError } from "../src/core/sheetFile";
import { MAX_BYTES } from "../src/todos/todos";
import { todoFileChanges } from "../src/todos/todosFile";

const refusal = (existing: string | null, text: string) => {
  try {
    assertSheetText(existing, text);
    return null;
  } catch (error) {
    if (error instanceof SheetWriteError) return error.reason;
    throw error;
  }
};

describe("inFileStyle", () => {
  test("keeps the file's CRLF endings and BOM for the app's LF text", () => {
    const old = "\uFEFF# Todos\r\n\r\n- [ ] one\r\n- [ ] two\r\n";
    expect(inFileStyle(old, "# Todos\n\n- [x] one\n- [ ] two\n- [ ] three\n")).toBe("\uFEFF# Todos\r\n\r\n- [x] one\r\n- [ ] two\r\n- [ ] three\r\n");
    expect(inFileStyle(old, "# Todos\n\n- [ ] one\n- [ ] two\n")).toBe(old);
  });

  test("untouched head and tail lines of a mixed file keep their bytes", () => {
    const old = "a\r\nb\nc\r\nd\n";
    expect(inFileStyle(old, "a\nB\nc\nd\n")).toBe("a\r\nB\nc\r\nd\n");
  });

  test("an unchanged line between two edits keeps its own ending in a mixed file", () => {
    expect(inFileStyle("a\r\nb\nc\r\nd\r\n", "A\nb\nc\nD\n")).toBe("A\r\nb\nc\r\nD\r\n");
  });

  test("keeps a missing final newline and writes LF for a new file", () => {
    expect(inFileStyle("a\r\nb\r\n", "a\nb")).toBe("a\r\nb");
    expect(inFileStyle(null, "# Chat wishes\n\n- ⬜ x\n")).toBe("# Chat wishes\n\n- ⬜ x\n");
    expect(inFileStyle("\uFEFFx\n", "")).toBe("");
  });

  test("a client BOM or CRLF is normalized to the file's own style", () => {
    expect(inFileStyle("a\nb\n", "\uFEFFa\r\nc\r\n")).toBe("a\nc\n");
  });
});

describe("assertSheetText", () => {
  const marker = "<!-- pa id=abcd1234 -->";
  const old = `- [ ] one ${marker}\n- [ ] two\n`;

  test("accepts kept, moved or dropped markers and ordinary comments", () => {
    expect(refusal(old, `- [ ] two\n- [x] one again ${marker}\n`)).toBeNull();
    expect(refusal(old, "- [ ] two\n")).toBeNull();
    expect(refusal(old, "- [ ] two <!-- page break -->\n")).toBeNull();
  });

  test("refuses new, edited, copied and unclosed markers", () => {
    expect(refusal(old, `${old}- [ ] three <!-- pa id=ffff0000 -->\n`)).toBe("new_marker");
    expect(refusal(old, "- [ ] one <!-- pa id=abcd1235 -->\n")).toBe("new_marker");
    expect(refusal(old, "- [ ] one <!--pa id=abcd1234-->\n")).toBe("new_marker");
    expect(refusal(old, "- [ ] one <!-- pa:n7 -->\n")).toBe("new_marker");
    expect(refusal(old, `${old}- [ ] copy ${marker}\n`)).toBe("duplicate_marker");
    expect(refusal(old, "- [ ] one <!-- pa id=abcd1234\n")).toBe("new_marker");
    expect(refusal(old, "- [ ] one <!-- pa\n- [ ] x -->\n")).toBe("new_marker");
    expect(refusal(null, "- [ ] x <!-- pa id=abcd1234 -->\n")).toBe("new_marker");
  });

  test("an unclosed PA comment already in the file stays line-bounded and never blocks a save", () => {
    const messy = `- [ ] note about \`<!-- pa\`\n- [ ] ship ${marker}\n`;
    expect(refusal(messy, `- [ ] note about \`<!-- pa\`\n- [x] ship ${marker}\n`)).toBeNull();
    expect(refusal(messy, `- [ ] ship ${marker}\n`)).toBeNull();
  });

  test("refuses oversized and malformed text", () => {
    expect(refusal(old, "x".repeat(MAX_BYTES + 1))).toBe("too_large");
    expect(refusal(old, "a\rb\n")).toBe("malformed_text");
    expect(refusal(old, "a�\n")).toBe("malformed_text");
    expect(refusal(old, "\uD800\n")).toBe("malformed_text");
  });
});

describe("diffSheetItems", () => {
  const row = (text: string, status = "open", id: string | null = null) => ({ id, text, status });

  test("pairs by unique id first, then text, then order among unmarked rows", () => {
    const before = [row("a", "open", "id-a"), row("b"), row("c")];
    const after = [row("c"), row("A!", "done", "id-a"), row("b2")];
    expect(diffSheetItems(before, after)).toEqual([
      { type: "set", before: before[0]!, after: after[1]!, id: "id-a" },
      { type: "set", before: before[1]!, after: after[2]!, id: null },
    ]);
  });

  test("a marked row whose marker is gone is deleted, never paired with an unmarked row", () => {
    const before = [row("a", "open", "id-a")];
    for (const after of [[row("new")], [row("a")], [row("a", "done")]]) {
      expect(diffSheetItems(before, after)).toEqual([{ type: "delete", before: before[0]!, id: "id-a" }, { type: "add", after: after[0]!, id: null }]);
    }
  });

  test("dropping one copy of a duplicated id logs no delete under the surviving id", () => {
    const before = [row("real", "open", "dup"), row("copy", "open", "dup")];
    expect(diffSheetItems(before, [row("real", "open", "dup")])).toEqual([{ type: "delete", before: before[1]!, id: null }]);
    expect(diffSheetItems(before, [row("real", "done", "dup"), row("copy", "open", "dup")])).toEqual([
      { type: "set", before: before[0]!, after: row("real", "done", "dup"), id: null },
    ]);
  });

  test("deleting every copy of a duplicated id logs it once; a re-added row keeps its id", () => {
    const before = [row("a", "open", "dup"), row("b", "open", "dup")];
    expect(diffSheetItems(before, []).map((change) => change.id)).toEqual(["dup", null]);
    expect(diffSheetItems([], [row("back", "done", "kept")])).toEqual([{ type: "add", after: row("back", "done", "kept"), id: "kept" }]);
  });

  test("unchanged rows produce nothing", () => {
    expect(diffSheetItems([row("a"), row("a")], [row("a"), row("a")])).toEqual([]);
  });
});

describe("file change bookkeeping", () => {
  test("to-dos: adds, status/text changes and deletes keep marker ids", () => {
    const before = "- [ ] keep <!-- pa id=keep0001 -->\n- [ ] drop <!-- pa id=drop0001 -->\n- [ ] plain\n";
    const after = "- [x] keep renamed <!-- pa id=keep0001 -->\n- [ ] plain\n  - Note: more\n- [/] brand new\n";
    const changes = todoFileChanges(before, after);
    expect(changes).toEqual([
      { itemId: "drop0001", kind: "todo.delete", text: "drop" },
      { itemId: "keep0001", kind: "todo.set", text: "keep renamed", status: "done", done: true },
      { itemId: expect.any(String), kind: "todo.set", text: "plain" },
      { itemId: expect.any(String), kind: "todo.add", text: "brand new", status: "partly", done: false },
    ]);
  });

  test("wishes: only a line's own trailing marker counts as its id", () => {
    const before = "# Chat wishes\n\n## A\n\n- ⬜ first <!-- pa id=wish0001 -->\n- ⬜ second\n";
    const after = "# Chat wishes\n\n## A\n\n- ✅ first <!-- pa id=wish0001 -->\n";
    expect(wishFileChanges(before, after)).toEqual([
      { type: "delete", before: { id: null, text: "second", status: "open" }, id: null },
      { type: "set", before: { id: "wish0001", text: "first", status: "open" }, after: { id: "wish0001", text: "first", status: "done" }, id: "wish0001" },
    ]);
  });
});

describe("prepareSheetText", () => {
  const prepare = (existing: string | null, sent: string) => {
    try {
      return prepareSheetText(existing, sent, () => {});
    } catch (error) {
      if (error instanceof SheetWriteError) return error.reason;
      throw error;
    }
  };

  test("checks the app's own text before restyling, so a lone CR can't turn into CRLF", () => {
    expect(prepare("- [ ] one\n", "- [x] one\r\r\n")).toBe("malformed_text");
    expect(prepare("- [ ] one\n", "- [ ] one\r\r\n")).toBe("malformed_text");
  });

  test("a parser failure is refused as unparseable", () => {
    expect(() => prepareSheetText(null, "x\n", () => {
      throw new Error("bad");
    })).toThrow(new SheetWriteError("unparseable"));
  });
});

describe("wish rows use the parser's raw marker id", () => {
  const head = "# Chat wishes\n\n## A\n\n";

  test("a marker on a continuation line still names the wish", () => {
    const before = `${head}- ⬜ Support offline mode\n  when traveling <!-- pa id=wish0001 -->\n`;
    expect(wishFileChanges(before, head)).toEqual([
      { type: "delete", before: { id: "wish0001", text: "Support offline mode\nwhen traveling", status: "open" }, id: "wish0001" },
    ]);
  });

  test("a copied wish id is never logged as one wish", () => {
    const before = `${head}- ⬜ copy <!-- pa id=wish0001 -->\n- ⬜ real <!-- pa id=wish0001 -->\n`;
    expect(wishFileChanges(before, `${head}- ✅ copy <!-- pa id=wish0001 -->\n- ⬜ real <!-- pa id=wish0001 -->\n`).map((change) => change.id)).toEqual([null]);
    expect(wishFileChanges(before, `${head}- ⬜ real <!-- pa id=wish0001 -->\n`).map((change) => change.id)).toEqual([null]);
  });
});

