import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { type TidyCompress, tidyListText, unifiedDiff } from "../src/core/tidyList";
import { parseTodoLines } from "../src/todos/parser";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "tidy", name), "utf8");
const wishShape = (text: string) => parseWishes(text).sections.flatMap((s) => s.wishes.map((w) => [s.title, w.markerId ?? null, w.status]));
const todoShape = (text: string) => parseTodoLines(text).tasks.map((t) => [t.marker?.id ?? null, t.status, t.marker?.noteId ?? null]);
const markers = (text: string) => [...text.matchAll(/<!--\s*pa\b[^>]*-->/g)].map((m) => m[0]);

describe("list cleanup", () => {
  test("wishes: compresses titles and sub-points, keeps markers, statuses, sections, order and From lines, drops the legend", async () => {
    const before = fixture("wishes.md");
    const after = await tidyListText(before, "wishes", { sourceTitles: ["Export chat"] });
    expect(wishShape(after)).toEqual(wishShape(before));
    expect(markers(after)).toEqual(markers(before));
    expect(after).toBe([
      "# Chat wishes",
      "",
      "## Navigation",
      "",
      "From [Sidebar thread](<https://app.t3.codes/threads/p1/t-side>):",
      "",
      "- ✅ To-dos use the same left project list as wishes <!-- pa id=aaaa1111 -->",
      "  - Installed Dec 8",
      "  - Note: looks good on the laptop",
      "- 🟡 Keyboard navigation in the sidebar <!-- pa id=bbbb2222 -->",
      "  - Waiting on you: pick the shortcut set",
      "- ⬜ Pin favorite projects at the top <!-- pa id=cccc3333 n=4 -->",
      "",
      "## Lists",
      "",
      "- ⬜ Export the wish list as CSV <!-- pa id=dddd4444 -->",
      "  - Still open: pick the columns",
      "- ✅ Hand-written wish without a marker",
      "  - with a detail",
      "    continued on a second line",
      "",
    ].join("\n"));
    expect(await tidyListText(after, "wishes")).toBe(after);
  });

  test("todos: keeps owner and due tags, notes, nested tasks and note ids", async () => {
    const before = fixture("todos.md");
    const after = await tidyListText(before, "todos", { sourceTitles: ["Invoice thread"] });
    expect(todoShape(after)).toEqual(todoShape(before));
    expect(markers(after)).toEqual(markers(before));
    expect(after).toContain("- [ ] Migrate the billing table (Bob) [due: Friday] <!-- pa id=eeee5555 n=3 -->\n  - Note: ask Bob about the old rows\n");
    expect(after).toContain("- [x] Send the invoice <!-- pa id=abcd7777 -->\n  - [ ] Nested follow-up <!-- pa id=abcd8888 -->\n");
  });

  test("model output passes the same post-check; anything it breaks falls back to the deterministic clean", async () => {
    const compress: TidyCompress = async (items) => new Map(items.map((item) => {
      if (item.title.startsWith("Keyboard")) return [item.key, { title: "✅ Sidebar keyboard shortcuts <!-- pa id=ffff0000 -->", subPoints: [] }];
      if (item.title.startsWith("Pin")) return [item.key, { title: "Pin favorites first (see 13f04deb4)", subPoints: ["Council: Opus r1 9", "a", "b", "c", "d"] }];
      if (item.title.startsWith("Export")) return [item.key, { title: "Export wishes to CSV", subPoints: ["Waiting on you: pick the columns"] }];
      return [item.key, { title: item.title, subPoints: item.subPoints }];
    }));
    const before = fixture("wishes.md");
    const after = await tidyListText(before, "wishes", { compress });
    expect(wishShape(after)).toEqual(wishShape(before));
    expect(markers(after)).toEqual(markers(before));
    expect(after).toContain("- 🟡 Keyboard navigation in the sidebar <!-- pa id=bbbb2222 -->\n  - Waiting on you: pick the shortcut set\n");
    expect(after).toContain("- ⬜ Pin favorites first <!-- pa id=cccc3333 n=4 -->\n");
    expect(after).toContain("- ⬜ Export wishes to CSV <!-- pa id=dddd4444 -->\n  - Waiting on you: pick the columns\n");
  });

  test("caps sub-points at 3 around kept marked lines, keeps BOM and CRLF", async () => {
    const before = "﻿# Chat wishes\r\n\r\n- ⬜ Wish <!-- pa id=aaaa1111 -->\r\n  - One\r\n  - Two\r\n  - Kept <!-- pa id=bbbb2222 -->\r\n  - Three\r\n  - Four\r\n";
    const after = await tidyListText(before, "wishes");
    expect(after).toBe("﻿# Chat wishes\r\n\r\n- ⬜ Wish <!-- pa id=aaaa1111 -->\r\n  - One\r\n  - Two\r\n  - Kept <!-- pa id=bbbb2222 -->\r\n");
  });

  test("a rewrite can't change an item's status or turn it into a heading", async () => {
    const titles = ["[x] Done already", "# Big heading", "✅ Finished"];
    const compress: TidyCompress = async (items) => new Map(items.map((item, index) => [item.key, { title: titles[index]!, subPoints: [] }]));
    const todos = "- [ ] a <!-- pa id=aaaa1111 -->\n- [ ] b <!-- pa id=bbbb2222 -->\n- [/] c <!-- pa id=cccc3333 -->\n";
    expect(await tidyListText(todos, "todos", { compress })).toBe(
      "- [ ] Done already <!-- pa id=aaaa1111 -->\n- [ ] Big heading <!-- pa id=bbbb2222 -->\n- [/] Finished <!-- pa id=cccc3333 -->\n",
    );
  });

  test("unified diff", () => {
    expect(unifiedDiff("a\nb\nc\n", "a\nB\nc\n", "f.md")).toBe("--- a/f.md\n+++ b/f.md\n@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n \n");
    expect(unifiedDiff("same\n", "same\n", "f.md")).toBe("");
  });
});
