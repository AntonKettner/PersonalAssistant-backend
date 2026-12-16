import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { validateAndConvertThreadExtraction, type ExtractedThreadItem } from "../src/core/extractThreads";
import { applyItemsToTodoFile, applyItemsToWishFile } from "../src/core/writer";
import { cleanItemTitle, cleanSubPoint, dueDay, dueOn, dueWords, withDeadline, itemTextIssues, restateDue } from "../src/core/itemText";
import { sectionHeadings, splitLinesPreservingEndings } from "../src/todos/parser";

// Exact cleanups of fixed cases; owner-text, phrase and source-suffix invariants live in listText.property.test.ts.
const TITLES: [bad: string, good: string, sourceTitles: string[]][] = [
  [
    "Slice 4: To-dos use the same left project list as wishes — app UI, Opus / Sol / Gemini 9.5 / 9 / – (r3–r4, Gemini quota), app 13f04deb4",
    "To-dos use the same left project list as wishes",
    [],
  ],
  ["Fix the sidebar crash in packages/app/src/Sidebar.tsx", "Fix the sidebar crash", []],
  ["Meeting list loads faster (merged in 13f04deb4 on full-t3/fast-list)", "Meeting list loads faster", []],
  ["Search finds archived notes; 349/349 pass", "Search finds archived notes", []],
  ["Issue 12: Snooze a to-do until tomorrow", "Snooze a to-do until tomorrow", []],
  ["Ship export — on fix/csv-export by 2026-12-20", "Ship export by 2026-12-20", []],
  ["Read the notes — 12 tests pass ([notes](https://example.com/n))", "Read the notes [notes](https://example.com/n)", []],
  ["Call the bank tomorrow (r2)", "Call the bank tomorrow", []],
  ["Export works — on fix/csv-export", "Export works", []],
  ["Search is faster — 9.5 / 9", "Search is faster", []],
  ["Bulk edit (r2)", "Bulk edit", []],
  ["Sidebar fix — see src/Sidebar.tsx", "Sidebar fix", []],
  ["Import works — 349/349 pass", "Import works", []],
  ["Keep the window size (Chat about windows) between launches", "Keep the window size (Chat about windows) between launches", ["Chat about windows"]],
];

const SUB_POINTS: [bad: string, good: string | null][] = [
  ["Merged in 13f04deb4 on full-t3/foo", null],
  ["Gemini quota 12% left", "Gemini quota 12% left"],
  ["Waiting on you: decide quota display", "Waiting on you: decide quota display"],
  ["Shipped in 13f04deb4", null],
  ["Reviewed r3", null],
  ["Opus / Sol / Gemini 9.5 / 9 / –", null],
  ["Installed Dec 8 — commit 13f04deb4", "Installed Dec 8"],
  ["Installed Dec 8", "Installed Dec 8"],
  ["Waiting on you: sign off by 2026-12-20 — 9.5 / 9", "Waiting on you: sign off by 2026-12-20"],
  ["Waiting on you: pick a design", "Waiting on you: pick a design"],
  ["Still open: the export button", "Still open: the export button"],
  ["Key rejected by the old version ([source](<https://app.t3.codes/threads/a/b>))", "Key rejected by the old version"],
  ["See the [fix notes](<https://app.t3.codes/threads/a/b>) for details", "See the [fix notes](<https://app.t3.codes/threads/a/b>) for details"],
];

describe("item text post-check", () => {
  test.each(TITLES)("title %p reads %p", (bad, good, sources) => {
    expect(cleanItemTitle(bad, sources)).toBe(good);
    expect(itemTextIssues(good)).toEqual([]);
  });

  test.each(SUB_POINTS)("sub-point %p becomes %p", (bad, good) => {
    expect(cleanSubPoint(bad, ["https://app.t3.codes/threads/a/b"])).toBe(good);
  });

  test("a legacy link suffix that is not the item's own source stays", () => {
    expect(cleanSubPoint("Key rejected by the old version ([source](<https://app.t3.codes/threads/a/b>))")).toBe("Key rejected by the old version ([source](<https://app.t3.codes/threads/a/b>))");
  });

  test("names each broken rule", () => {
    expect(itemTextIssues("Merged 13f04deb4 on full-t3/x, Opus / Sol 9.5/9, see src/a.ts, 12 tests pass, Slice 3")).toEqual(
      ["commit", "branch", "score", "model", "path", "test_count", "bookkeeping"],
    );
  });
});

describe("writer sub-point cap", () => {
  test("a wish takes at most 3 sub-points; notes do not count", () => {
    const file = ".chat-wishes/wishes.md";
    const source = "## Core\n\n- ⬜ Wish <!-- pa id=aaaa1111 -->\n  - One\n  - Note: mine\n  - Two\n  - Three\n";
    const result = applyItemsToWishFile(source, [{ id: "aaaa1111", kind: "wish.detail", file, text: "Four" }]);
    expect(result.changed).toBe(false);
    expect(result.results[0]).toMatchObject({ status: "skipped", reason: "detail_limit" });
    const room = applyItemsToWishFile("- ⬜ Wish <!-- pa id=aaaa1111 -->\n  - Note: mine\n", [{ id: "aaaa1111", kind: "wish.detail", file, text: "One" }]);
    expect(room.content).toBe("- ⬜ Wish <!-- pa id=aaaa1111 -->\n  - Note: mine\n  - One\n");
  });

  test("a new wish gets no source link appended", () => {
    const thread = { kind: "thread", threadId: "t-1", title: "Chat", link: "https://app.t3.codes/threads/p/t-1", occurredAt: "2026-01-01T00:00:00.000Z" } as const;
    const result = applyItemsToWishFile("", [{ id: "bbbb2222", kind: "wish.add", file: ".chat-wishes/wishes.md", text: "Export to CSV" }], { source: thread });
    expect(result.content).toBe("## Unsorted\n\n- ⬜ Export to CSV <!-- pa id=bbbb2222 -->\n");
  });

  test("a heading the file lacks starts its own section; an existing one is reused whatever its case", () => {
    const file = ".chat-wishes/wishes.md";
    const base = "## Core\n\n- ⬜ Old <!-- pa id=aaaa1111 -->\n";
    const added = applyItemsToWishFile(base, [{ id: "bbbb2222", kind: "wish.add", file, heading: "Habermas fixes", text: "Fix A" }]);
    expect(added.content).toBe(`${base}\n## Habermas fixes\n\n- ⬜ Fix A <!-- pa id=bbbb2222 -->\n`);
    const reused = applyItemsToWishFile(added.content, [{ id: "cccc3333", kind: "wish.add", file, heading: "habermas  FIXES", text: "Fix B" }]);
    expect(reused.content).toBe(`${added.content}- ⬜ Fix B <!-- pa id=cccc3333 -->\n`);
  });

  test("every heading the digest lists takes an item back verbatim, for wishes and to-dos", () => {
    const fixtures = [
      "## C#\n\n- ITEM\n\n## Core ##\n\n- ITEM\n",
      "\uFEFF## Release  work\r\n\r\n- ITEM\r\n\r\n## Next\r\n",
      "## Core\n\n```sh\n# not a heading\n```\n\n- ITEM\n\n## Later\n\n- ITEM\n",
      "## Core\n\n- ITEM\n\n<!--\n## Hidden\n-->\n\n## Later\n\n- ITEM\n",
      "## Core\n\n- ITEM\n\n<details>\n## Inside\n</details>\n\n## Later\n\n- ITEM\n",
      "## # Release\n\n- ITEM\n\n## ###\n\n- ITEM\n\n## Release <!-- notes -->\n\n- ITEM\n",
      "## Release\n\n- ITEM\n\n## Release\u00a0#\n\n- ITEM\n\n#Setext\n---\n",
    ];
    const lists = [
      { item: "⬜ Old <!-- pa id=aaaa1111 -->", add: (base: string, heading: string) => applyItemsToWishFile(base, [{ id: "bbbb2222", kind: "wish.add", file: "w.md", heading, text: "Fix A" }]) },
      { item: "[ ] Old <!-- pa id=aaaa1111 -->", add: (base: string, heading: string) => applyItemsToTodoFile(base, [{ id: "bbbb2222", kind: "todo.add", file: "t.md", heading, text: "Fix A" }]) },
    ];
    for (const fixture of fixtures) {
      for (const list of lists) {
        const base = fixture.replace(/ITEM/g, () => list.item).replace("aaaa1111", "aaaa0000");
        const listed = sectionHeadings(splitLinesPreservingEndings(base));
        for (const { title } of listed.filter((h) => h.title)) {
          const lines = splitLinesPreservingEndings(list.add(base, title).content);
          const added = lines.findIndex((line) => line.includes("bbbb2222"));
          expect(sectionHeadings(lines).length).toBe(listed.length);
          expect(sectionHeadings(lines).findLast((h) => h.index < added)?.title).toBe(title);
        }
      }
    }
  });

  test("asking twice for the same section name starts one section that holds both items", () => {
    const names: [string, string][] = [["C#", "## Core\n"], ["Foo ## #", "## Core\n"], ["## # Release", "## Core\n"], ["Release  work ##", "## Core\n"], ["\u00dcber", "## U\u0308ber\n"]];
    for (const [heading, base] of names) {
      const before = sectionHeadings(splitLinesPreservingEndings(base)).length;
      const adds = (text: string, id: string) => [{ id, kind: "wish.add" as const, file: "w.md", heading, text }];
      const once = applyItemsToWishFile(base, adds("Fix A", "aaaa1111")).content;
      const twice = applyItemsToWishFile(once, adds("Fix B", "bbbb2222")).content;
      const lines = splitLinesPreservingEndings(twice);
      const headings = sectionHeadings(lines);
      const under = (id: string) => headings.findLast((h) => h.index < lines.findIndex((l) => l.includes(id)))?.index;
      expect(headings.length - before).toBeLessThanOrEqual(1);
      expect(under("aaaa1111")).toBe(under("bbbb2222"));
    }
  });

  test("items without a heading join a legacy New section before an Unsorted one is made", () => {
    const base = "## New\n\n- ⬜ Old <!-- pa id=aaaa1111 -->\n";
    const result = applyItemsToWishFile(base, [{ id: "bbbb2222", kind: "wish.add", file: ".chat-wishes/wishes.md", heading: null, text: "Fix A" }]);
    expect(result.content).toBe(`${base}- ⬜ Fix A <!-- pa id=bbbb2222 -->\n`);
  });

  test("an extracted to-do with a new heading starts that section", () => {
    const base = "## Core\n\n- [ ] Old <!-- pa id=aaaa1111 -->\n";
    const result = applyItemsToTodoFile(base, [{ id: "bbbb2222", kind: "todo.add", file: "TODO.md", heading: "Release", text: "Tag the build" }]);
    expect(result.content).toBe(`${base}\n## Release\n\n- [ ] Tag the build <!-- pa id=bbbb2222 -->\n`);
  });
});

describe("thread extraction post-check", () => {
  test("cleans titles, drops trail-only details and keeps owner-facing ones", () => {
    const text = "Done: CSV export shipped in 13f04deb4. Council: Opus / Sol r1 9/9. Installed Dec 8.";
    const entry = { v: 1 as const, entryId: "e1", kind: "final" as const, threadId: "t1", title: "CSV thread", link: null, occurredAt: "2026-12-01T10:00:00.000Z", text };
    const base: ExtractedThreadItem = {
      kind: "wish.add", entryId: "e1", quote: "CSV export shipped", ref: null, id: null, file: null, heading: null, text: null,
      status: null, requester: null, owner: null, due: null, waiting_for_user: null, wish_ids: null, coverage: null, category: null,
    };
    const lookup = {
      wishesRelPath: ".chat-wishes/wishes.md", wishesWritable: true, todoTargetRelPath: ".todos/README.md", todoTargetWritable: true,
      timelineRelPath: ".meetings/timeline.md", timelineWritable: true, writableTodoFiles: new Set<string>(),
      wishStatusById: new Map(), todoDoneById: new Map(), fileById: new Map(), setAsideTitles: new Set<string>(),
    };
    const { batches, rejected } = validateAndConvertThreadExtraction({
      db: new Database(":memory:"), projectId: "p", entries: [entry], lookup, knownIds: new Set(), nextId: () => "cccc3333",
      extraction: { items: [
        { ...base, ref: "n1", text: "Slice 2: CSV export — app 13f04deb4 (CSV thread)", status: "done" },
        { ...base, kind: "wish.detail", id: "n1", text: "Council: Opus / Sol r1 9/9" },
        { ...base, kind: "wish.detail", id: "n1", text: "Installed Dec 8" },
      ] },
    });
    expect(rejected.map((item) => item.reason)).toEqual(["technical_detail"]);
    expect(batches[0]?.items.map((item) => ("text" in item ? item.text : null))).toEqual(["CSV export", "Installed Dec 8"]);

    const quote = "We need your approval by Friday";
    const next = validateAndConvertThreadExtraction({
      db: new Database(":memory:"), projectId: "p", entries: [{ ...entry, text: quote }], lookup, knownIds: new Set(),
      extraction: { items: [
        { ...base, kind: "todo.add", quote, text: "Approve plan", owner: "user", waiting_for_user: "approval", due: "Friday" },
        { ...base, kind: "todo.add", quote, text: "Approve draft", owner: "Finance", waiting_for_user: "approval" },
        { ...base, quote, text: "Approval", status: "done", waiting_for_user: "approval" },
      ] },
    });
    const items = next.batches[0]!.items;
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ text: "Approve plan by 2026-12-04", waitingOnUser: true });
    expect(items[1]).not.toHaveProperty("waitingOnUser");
    expect(items[2]).not.toHaveProperty("waitingOnUser");
  });
});

test("a deadline is written in the due grammar the app's to-do parser reads", () => {
  expect(dueWords("2026-12-21")).toBe("by 2026-12-21");
  expect(dueWords("tomorrow")).toBe("by tomorrow");
  expect(dueWords("until 2027-01-05")).toBe("until 2027-01-05");
});

test("relative deadlines become the ISO day they mean on the meeting's date", () => {
  const tuesday = "2026-12-01T10:00:00.000Z";
  const cases: [string, string | null][] = [
    ["2026-12-21", "2026-12-21"], ["today", "2026-12-01"], ["by tomorrow", "2026-12-02"], ["Friday", "2026-12-04"],
    ["this Tuesday", "2026-12-01"], ["next Monday", "2026-12-07"], ["Monday", "2026-12-07"], ["end of week", "2026-12-06"],
    ["next week", "2026-12-13"], ["in 3 days", "2026-12-04"], ["once approval arrives", null], ["end of Q1", null],
  ];
  for (const [phrase, day] of cases) expect([phrase, dueDay(phrase, tuesday)]).toEqual([phrase, day]);
  expect(dueOn("until Friday", tuesday)).toBe("until 2026-12-04");
  expect(dueOn("end of sprint", tuesday)).toBe("by end of sprint");
  expect(restateDue("Ping Bob by Friday about it", "friday", tuesday)).toBe("Ping Bob by 2026-12-04 about it");
});

test("new deadlines use the source day without rewriting links or duplicating dates", () => {
  const said = "2026-12-01T10:00:00Z";
  expect(withDeadline("Freigabe bis Freitag", "Freitag", said)).toBe("Freigabe bis 2026-12-04");
  expect(withDeadline("Antwort", "bis morgen", said)).toBe("Antwort bis 2026-12-02");
  expect(withDeadline("See https://example.org/friday", "Friday", said)).toBe("See https://example.org/friday by 2026-12-04");
  expect(withDeadline("Ship by 2026-12-04", "Friday", said)).toBe("Ship by 2026-12-04");
  expect(withDeadline("[Plan by Friday](https://example.org)", "Friday", said)).toBe("[Plan by Friday](https://example.org) by 2026-12-04");
  expect(withDeadline("Ship 2026-12-04", "2026-12-04", said)).toBe("Ship by 2026-12-04");
});
