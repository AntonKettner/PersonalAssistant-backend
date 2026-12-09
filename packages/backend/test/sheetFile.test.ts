import { describe, expect, test } from "bun:test";
import { wishFileChanges } from "../src/automations/wishesEdit";
import { assertSheetText, diffSheetItems, inFileStyle, SheetWriteError } from "../src/core/sheetFile";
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
    const old = "﻿# Todos\r\n\r\n- [ ] one\r\n- [ ] two\r\n";
    expect(inFileStyle(old, "# Todos\n\n- [x] one\n- [ ] two\n- [ ] three\n")).toBe("﻿# Todos\r\n\r\n- [x] one\r\n- [ ] two\r\n- [ ] three\r\n");
    expect(inFileStyle(old, "# Todos\n\n- [ ] one\n- [ ] two\n")).toBe(old);
  });

  test("untouched head and tail lines of a mixed file keep their bytes", () => {
    const old = "a\r\nb\nc\r\nd\n";
    expect(inFileStyle(old, "a\nB\nc\nd\n")).toBe("a\r\nB\nc\r\nd\n");
  });

  test("keeps a missing final newline and writes LF for a new file", () => {
    expect(inFileStyle("a\r\nb\r\n", "a\nb")).toBe("a\r\nb");
    expect(inFileStyle(null, "# Chat wishes\n\n- ⬜ x\n")).toBe("# Chat wishes\n\n- ⬜ x\n");
    expect(inFileStyle("﻿x\n", "")).toBe("");
  });

  test("a client BOM or CRLF is normalized to the file's own style", () => {
    expect(inFileStyle("a\nb\n", "﻿a\r\nc\r\n")).toBe("a\nc\n");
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
    expect(refusal(null, "- [ ] x <!-- pa id=abcd1234 -->\n")).toBe("new_marker");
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
      { type: "set", before: before[0]!, after: after[1]! },
      { type: "set", before: before[1]!, after: after[2]! },
    ]);
  });

  test("a marked row whose marker is gone is deleted, not paired by order", () => {
    const before = [row("a", "open", "id-a")];
    const after = [row("new")];
    expect(diffSheetItems(before, after)).toEqual([{ type: "delete", before: before[0]! }, { type: "add", after: after[0]! }]);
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
      { type: "delete", before: { id: null, text: "second", status: "open" } },
      { type: "set", before: { id: "wish0001", text: "first", status: "open" }, after: { id: "wish0001", text: "first", status: "done" } },
    ]);
  });
});
