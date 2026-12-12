import { expect, test } from "bun:test";
import { parseCouncil, parseWishes } from "../src/automations/wishesMarkdown";

const load = async (name: string) => Bun.file(new URL(`./fixtures/chat-wishes/${name}.md`, import.meta.url)).text();

test("legacy wishes keep their text and only leading markers set a status", async () => {
  const parsed = parseWishes(await load("legacy"));
  expect(parsed.sections.flatMap((section) => section.wishes)).toMatchObject([
    { status: "none", textMd: "A completed change had a regression. ✅ Fixed in `123abcd`; 🔁 reopened for another pass:", detailMd: "- Check the second path.\n- Keep the existing shortcut." },
    { status: "none", textMd: "A note without a status." },
    { textMd: "**The first request** (`123abcd`)." },
    { textMd: "The second request." },
    { textMd: "The [third request](<t3-thread://v2/fixture-project/third>)." },
    { textMd: "Pick a destination." },
    { textMd: "Confirm the schedule." },
    { textMd: "Keep the schedule." },
  ]);
});

test("the normalized format preserves wish counts and keeps detail bullets out of the wish list", async () => {
  const parsed = parseWishes(await load("normalized"));
  expect(parsed.counts).toEqual({ open: 3, partly: 2, done: 2, parked: 0, none: 0 });
  expect(parsed.sections[0]?.wishes).toMatchObject([
    { status: "open", textMd: "A completed change had a regression.", detailMd: "- Fixed in `123abcd`.\n- Check the second path.\n- Keep the existing shortcut." },
  ]);
  const followUps = parsed.sections.find((section) => section.title === "Follow-ups");
  expect(followUps?.source).toEqual({
    threadId: "first", title: "First follow-up", link: "https://app.t3.codes/threads/fixture-project/first",
  });
  expect(followUps?.wishes.map((wish) => wish.source?.threadId)).toEqual(["first", "second", "third"]);
  expect(parsed.sections.flatMap((section) => section.wishes.filter((wish) => wish.waitingOnUser).map((wish) => wish.textMd)))
    .toEqual(["Pick a destination.", "Confirm the schedule."]);
});

test("code fences and inline code do not contribute wishes, status markers or sources", () => {
  const parsed = parseWishes([
    "# Chat wishes", "## Changes", "",
    "```md", "## Ignore this heading", "- ✅ Ignore this item", "```", "",
    "- **✅** Bold marker", "- ⬜ Keep `🔁` literal", "- Plain `✅` and [unsafe](https://example.test/thread/1)",
  ].join("\n"));
  expect(parsed.sections).toHaveLength(1);
  expect(parsed.sections[0]?.wishes).toMatchObject([
    { status: "done", textMd: "Bold marker" },
    { status: "open", textMd: "Keep `🔁` literal" },
    { status: "none", source: null },
  ]);
});

test("source links emit only hosted URLs and preserve rejected link labels", async () => {
  const model = parseWishes(await load("source-links"));
  const environment = "10e0146d-b60d-4d8c-aece-7014754f638d";
  const id = "95f23540-1de5-4b12-94e0-1e161bcbea91";
  expect(model.sections[0]?.wishes.map((wish) => wish.source)).toEqual([
    { threadId: `mcp:${id}`, title: "V2 MCP thread", link: `https://app.t3.codes/threads/${environment}/mcp%3A${id}` },
    { threadId: `mcp:${id}`, title: "Hosted MCP thread", link: `https://app.t3.codes/threads/${environment}/mcp%3A${id}` },
    { threadId: `mcp:${id}`, title: "Old scheme", link: null },
    { threadId: "thread", title: "Query", link: null },
    { threadId: "thread", title: "Fragment", link: null },
    { threadId: "thread", title: "Invalid environment", link: null },
    { threadId: "", title: "Invalid ID", link: null },
    { threadId: "", title: "Double encoding", link: null },
    { threadId: `mcp:${id}`, title: "Encoded V2 ID", link: null },
    { threadId: "", title: "Other link", link: null },
  ]);
});

test("only leading markers count, with a reopen exception for a done wish", () => {
  const parsed = parseWishes([
    "## Changes", "",
    "- Explain the ✅ icon",
    "- Explain the ✅ and 🔁 icons",
    "- ✅ Explain the 🔁 icon",
    "- ⬜ x … 🔁",
    "- 🟡 Still in progress ✅",
    "- ✅ Completed and later reopened 🔁",
    "- ✅ Completed. 🔁 Reopened for another pass",
    "- Completed **✅**",
    "- Reopened 🔁",
    "- Explain `✅`",
    "- [Explain](https://example.test) ✅ icon",
    "- A wish without a marker",
    "  on the first line ✅",
  ].join("\n"));
  expect(parsed.sections[0]?.wishes.map((wish) => wish.status)).toEqual([
    "none", "none", "done", "open", "partly", "open", "open", "none", "none", "none", "none", "none",
  ]);
});

test("only a standalone From line sets a source; prose starting with From stays a wish", () => {
  const parsed = parseWishes([
    "## Changes", "",
    "From the old flow, keep [the setup docs](https://app.t3.codes/threads/env/a) in the panel.", "",
    "From [Thread B](https://app.t3.codes/threads/env/b):", "",
    "- ⬜ Next wish",
  ].join("\n"));
  expect(parsed.sections[0]?.wishes).toMatchObject([
    { status: "none", textMd: "From the old flow, keep [the setup docs](https://app.t3.codes/threads/env/a) in the panel." },
    { status: "open", textMd: "Next wish", source: { threadId: "b", title: "Thread B" } },
  ]);
});

test("Change and Council sub-bullets become a wish's review and leave its other details", () => {
  const parsed = parseWishes([
    "## Changes", "",
    "- ✅ Reviewed wish",
    "  - Merged in `abc1234`.",
    "  - Change: app UI",
    "  - Council: Opus / Sol / Gemini r1 6/5/5 · r2 7/6.5/– · r3 9.5/9.5/9.5 (Gemini quota)",
    "  - Keep the shortcut.",
    "- ✅ Unreviewed backend wish",
    "  - **Change:** both.",
    "  - Council: none",
    "- ✅ Unknown values stay details",
    "  - Change: mobile",
    "  - Council: thorough",
    "- ⬜ No review",
    "- ✅ Odd council lines stay details",
    "  - Council: Opus / Sol r1 passed",
    "  - Change: constructor",
    "  - Change: [backend](https://example.test/commit/abc)",
    "  - Council: r1 6/5 (quota) · r2 9/9",
    "",
    "  - Change: app + backend",
    "",
    "  - Council: Opus / Sol r1 9/9 (r3 – rerun later)",
  ].join("\n"));
  expect(parsed.sections[0]?.wishes).toMatchObject([
    {
      detailMd: "- Merged in `abc1234`.\n- Keep the shortcut.",
      review: {
        change: "app",
        council: {
          members: ["Opus", "Sol", "Gemini"],
          rounds: [{ round: 1, scores: [6, 5, 5] }, { round: 2, scores: [7, 6.5, null] }, { round: 3, scores: [9.5, 9.5, 9.5] }],
          note: "Gemini quota",
        },
      },
    },
    { detailMd: null, review: { change: "both", council: "none" } },
    { detailMd: "- Change: mobile\n- Council: thorough", review: null },
    { detailMd: null, review: null },
    {
      detailMd: "- Council: Opus / Sol r1 passed\n- Change: constructor\n- Change: [backend](https://example.test/commit/abc)\n- Council: r1 6/5 (quota) · r2 9/9",
      review: { change: "both", council: { members: ["Opus", "Sol"], rounds: [{ round: 1, scores: [9, 9] }], note: "r3 – rerun later" } },
    },
  ]);
});

test("only the exact Council grammar parses; every other shape stays a detail", () => {
  const council = (members: string[], rounds: (number | null)[][], note: string | null = null) =>
    ({ members, rounds: rounds.map((scores, index) => ({ round: index + 1, scores })), note });
  const cases: [string, ReturnType<typeof parseCouncil>][] = [
    ["none", "none"],
    ["Not reviewed", "none"],
    ["Opus / Sol / Gemini r1 6/5/5 · r2 9.5/9.5/–", council(["Opus", "Sol", "Gemini"], [[6, 5, 5], [9.5, 9.5, null]])],
    ["Opus / Gemini 4 Neon r1 10/9 (quota)", council(["Opus", "Gemini 4 Neon"], [[10, 9]], "quota")],
    ["Opus r1 7 · r2 8 · r3 9.5", council(["Opus"], [[7], [8], [9.5]])],
    ["none of them liked it, r1 5/5", null],
    ["not reviewed yet, pending r1", null],
    ["r1 9/9", null],
    ["Opus / Sol r1 9/9 · r1 5/5", null],
    ["Opus / Sol r2 9/9 · r1 5/5", null],
    ["Opus / Sol r1 99/9", null],
    ["Opus / Sol r1 8/10.5", null],
    ["Opus r1 9.25", null],
    ["Opus r01 9", null],
    [`Opus r1 ${"9/".repeat(5000)}9 x`, null],
    ["Opus / Sol r1 8", null],
    ["Opus / Sol r1 passed", null],
    ["Opus / Sol r1 6/5 (quota) · r2 9/9", null],
    ["Opus / Sol r1 9/9 (r3 – rerun later)", council(["Opus", "Sol"], [[9, 9]], "r3 – rerun later")],
  ];
  for (const [value, expected] of cases) expect([value, parseCouncil(value)]).toEqual([value, expected]);
});

test("removing review lines keeps loose-list gaps and fenced code in the details unchanged", () => {
  const [wish] = parseWishes([
    "## Changes", "",
    "- ✅ Wish",
    "  - First", "",
    "  - Change: backend", "",
    "  - Second",
    "",
    "    ```",
    "    a", "", "", "", "    b",
    "    ```",
  ].join("\n")).sections[0]?.wishes ?? [];
  expect(wish?.review).toEqual({ change: "backend", council: null });
  expect(wish?.detailMd).toBe("- First\n\n- Second\n\n  ```\n  a\n\n\n\n  b\n  ```");
});

test("review lines at any position leave a wish's details exactly as they read without them", () => {
  const shapes: { items: string[]; loose: boolean; bullet?: string }[] = [
    { items: ["First", "Second", "Third"], loose: false },
    { items: ["First", "Second", "Third"], loose: true },
    { items: ["First", "Second"], loose: false, bullet: "1." },
    { items: ["Code:\n\n     ```\n     a\n\n\n     b\n     ```", "After"], loose: true },
    { items: ["Parent\n    - Child\n    - Child two", "Next"], loose: false },
    { items: ["Para one\n\n     Para two", "Next"], loose: true },
  ];
  const details = (items: string[], loose: boolean, bullet = "-") =>
    items.map((item) => `  ${bullet} ${item.replaceAll("     ", " ".repeat(bullet.length + 3))}`).join(loose ? "\n\n" : "\n");
  const read = (body: string) => parseWishes(`## Changes\n\n- ✅ Wish\n${body}\n`).sections[0]?.wishes[0];
  for (const { items, loose, bullet } of shapes) {
    const expected = read(details(items, loose, bullet))?.detailMd;
    for (let at = 0; at <= items.length; at++) {
      const withReview = [...items.slice(0, at), "Change: backend", "Council: Opus r1 9", ...items.slice(at)];
      const wish = read(details(withReview, loose, bullet));
      expect([items, at, wish?.review?.change, wish?.detailMd]).toEqual([items, at, "backend", expected]);
    }
  }
});

test("a removed first review line with its own indent leaves nested details nested", () => {
  const [wish] = parseWishes("## Changes\n\n- ✅ Wish\n   - Change: backend\n\n  - Parent\n    - Child\n").sections[0]?.wishes ?? [];
  expect(wish?.review?.change).toBe("backend");
  expect(wish?.detailMd).toBe("- Parent\n  - Child");
});

test("details keep their structure with tab indents and any line ending", () => {
  const read = (markdown: string) => parseWishes(markdown).sections[0]?.wishes[0];
  expect(read("- ✅ Wish\n\t- First\n  - Second")?.detailMd).toBe(read("- ✅ Wish\n\t- Change: backend\n\t- First\n  - Second")?.detailMd);
  expect(read("- ✅ Wish\n\t- First\n  - Second")?.detailMd).toBe("- First\n- Second");
  for (const eol of ["\n", "\r\n", "\r"]) {
    const wish = read(["- ✅ Wish", "  - Change: backend", "  - Keep the shortcut", "    - Nested"].join(eol));
    expect([eol, wish?.review?.change, wish?.detailMd]).toEqual([eol, "backend", "- Keep the shortcut\n  - Nested"]);
  }
});

test("tab-indented children keep their nesting, and review lines with bare links stay details", () => {
  const read = (markdown: string) => parseWishes(markdown).sections[0]?.wishes[0];
  expect(read("- ✅ Wish\n  - Parent\n\t - Child")?.detailMd).toBe("- Parent\n   - Child");
  const linked = read("- ✅ Wish\n  - Council: Sol r1 9 (see https://example.test/report)");
  expect([linked?.review, linked?.detailMd]).toEqual([null, "- Council: Sol r1 9 (see https://example.test/report)"]);
});

test("subItems exposes plain single-line editable sub-bullets and excludes review, Note, multi-line, nested, and ordered items", () => {
  const md = [
    "## Core",
    "",
    "- ⬜ Keyboard navigation <!-- pa id=w1000001 -->",
    "\t- Tab-indented detail",
    "  - Support Cmd+K quick switcher",
    "  * Preserve marker on edit <!-- pa id=sub10001 -->",
    "  + Keep literal `<!-- pa id=fake1001 -->` text",
    "  - Note: Check shortcut conflicts",
    "  - Change: app UI",
    "  - Council: Opus / Sol r1 9/9",
    "  - Multi-line detail",
    "    continued on next line",
    "  - Parent with nested child",
    "    - Grandchild item",
    "  1. Ordered step stays excluded",
    "- ✅ Plain wish without sub-bullets",
  ].join("\n");
  const wishes = parseWishes(md).sections[0]?.wishes ?? [];
  expect(wishes[0]?.subItems).toEqual([
    { line: 4, text: "Tab-indented detail" },
    { line: 5, text: "Support Cmd+K quick switcher" },
    { line: 6, text: "Preserve marker on edit" },
    { line: 7, text: "Keep literal `<!-- pa id=fake1001 -->` text" },
  ]);
  expect(wishes[0]?.note).toBe("Check shortcut conflicts");
  expect(wishes[0]?.review?.change).toBe("app");
  // detailMd remains backwards-compatible with all non-review/non-note details.
  expect(wishes[0]?.detailMd).toContain("- Support Cmd+K quick switcher");
  expect(wishes[0]?.detailMd).toContain("Multi-line detail");
  expect(wishes[0]?.detailMd).toContain("Grandchild item");
  expect(wishes[1]?.subItems).toEqual([]);
});
