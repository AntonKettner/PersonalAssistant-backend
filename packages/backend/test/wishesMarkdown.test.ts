import { expect, test } from "bun:test";
import { parseWishes } from "../src/automations/wishesMarkdown";

const load = async (name: string) => Bun.file(new URL(`./fixtures/chat-wishes/${name}.md`, import.meta.url)).text();

test("legacy markers, details and multiple From blocks under one heading survive parsing", async () => {
  const parsed = parseWishes(await load("legacy"));
  expect(parsed.counts).toEqual({ open: 2, partly: 2, done: 2, reopened: 1, none: 0 });
  expect(parsed.sections[0]?.wishes).toMatchObject([
    { line: 7, status: "reopened", detailMd: "- Check the second path.\n- Keep the existing shortcut." },
    { line: 10, status: "none", textMd: "A note without a status." },
  ]);
  const followUps = parsed.sections.find((section) => section.title === "Follow-ups");
  expect(followUps?.source?.threadId).toBe("first");
  expect(followUps?.wishes.map((wish) => wish.source?.threadId)).toEqual(["first", "second", "third"]);
  expect(followUps?.wishes[0]?.source).toEqual({
    threadId: "first", title: "First follow-up", link: "t3-thread://v2/fixture-project/first",
  });
  expect(parsed.sections.slice(-3).map((section) => section.wishes[0]?.waitingOnUser)).toEqual([true, true, false]);
});

test("the normalized format preserves wish counts and keeps detail bullets out of the wish list", async () => {
  const parsed = parseWishes(await load("normalized"));
  expect(parsed.counts).toEqual({ open: 2, partly: 2, done: 2, reopened: 1, none: 0 });
  expect(parsed.sections[0]?.wishes).toMatchObject([
    { status: "reopened", textMd: "A completed change had a regression.", detailMd: "- Fixed in `123abcd`.\n- Check the second path.\n- Keep the existing shortcut." },
  ]);
  expect(parsed.sections.find((section) => section.title === "Waiting on the user")?.wishes.every((wish) => wish.waitingOnUser)).toBe(true);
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
