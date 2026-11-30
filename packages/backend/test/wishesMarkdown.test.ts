import { expect, test } from "bun:test";
import { parseWishes } from "../src/automations/wishesMarkdown";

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
  expect(parsed.counts).toEqual({ open: 2, partly: 2, done: 2, reopened: 1, none: 0 });
  expect(parsed.sections[0]?.wishes).toMatchObject([
    { status: "reopened", textMd: "A completed change had a regression.", detailMd: "- Fixed in `123abcd`.\n- Check the second path.\n- Keep the existing shortcut." },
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
    "none", "none", "done", "open", "partly", "reopened", "reopened", "none", "none", "none", "none", "none",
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
