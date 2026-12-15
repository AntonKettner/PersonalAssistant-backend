import { describe, expect, test } from "bun:test";
import { workChanges } from "../src/core/workChanges";
import { assertSheetText, inFileStyle, prepareSheetText, SheetWriteError } from "../src/core/sheetFile";
import { MAX_BYTES } from "../src/todos/todos";
import { todoChanges } from "../src/todos/todosEdit";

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

describe("file change bookkeeping", () => {
  test("to-dos: adds, status/text changes and deletes keep marker ids", () => {
    const before = "- [ ] keep <!-- pa id=keep0001 -->\n- [ ] drop <!-- pa id=drop0001 -->\n- [ ] plain\n";
    const after = "- [x] keep renamed <!-- pa id=keep0001 -->\n- [ ] plain\n  - Note: more\n- [/] brand new\n";
    const saved = after.replace("plain", "plain <!-- pa id=plain001 -->").replace("brand new", "brand new <!-- pa id=new00001 -->");
    const changes = todoChanges(before, saved, undefined, { submitted: after });
    expect(changes[2]?.changes).toEqual([{ field: "note", before: null, after: "more" }]);
    expect(changes).toMatchObject([
      { itemId: "drop0001", kind: "todo.delete", text: "drop" },
      { itemId: "keep0001", kind: "todo.set", text: "keep renamed", status: "done", done: true },
      { itemId: expect.any(String), kind: "todo.set", text: "plain" },
      { itemId: expect.any(String), kind: "todo.add", text: "brand new", status: "partly", done: false },
    ]);
  });

  test("wishes: only a line's own trailing marker counts as its id", () => {
    const before = "# Chat wishes\n\n## A\n\n- ⬜ first <!-- pa id=wish0001 -->\n- ⬜ second\n";
    const after = "# Chat wishes\n\n## A\n\n- ✅ first <!-- pa id=wish0001 -->\n";
    expect(workChanges("wish", before, after)).toMatchObject([
      { action: "delete", text: "second", itemId: expect.stringMatching(/^deleted-/) },
      { action: "set", text: "first", status: "done", itemId: "wish0001" },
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
});

describe("wish rows use the parser's raw marker id", () => {
  const head = "# Chat wishes\n\n## A\n\n";

  test("a marker on a continuation line still names the wish", () => {
    const before = `${head}- ⬜ Support offline mode\n  when traveling <!-- pa id=wish0001 -->\n`;
    expect(workChanges("wish", before, head)).toMatchObject([
      { action: "delete", text: "Support offline mode\nwhen traveling", itemId: "wish0001" },
    ]);
  });
});
