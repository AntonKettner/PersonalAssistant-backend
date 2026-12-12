import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { cleanItemTitle, cleanSubPoint, itemTextIssues, keptPhrases, saysPhrase } from "../src/core/itemText";
import { type TidyCompress, tidyListText } from "../src/core/tidyList";

// Invariants of the item text post-check (fix(lists) commits 7c02e828, c71378d7, fb39eaff, 5b02396b, 17519698, 350e534e).

const pick = <T>(values: readonly T[]) => fc.constantFrom(...values);

// Owner text, including words the trail patterns once mistook for trail (7c02e828): quota, percentages, library names, bare folders, a single model name.
const ownerSentence = fc.array(pick([
  "Show", "the", "quota", "bars", "20% left", "warns in amber", "use three.js", "into docs/", "under the app", "Try drafting with Opus 5",
  "city council letter", "Call", "bank", "Export", "wish list", "keep the window size", "Budget", "sidebar", "Reply to Anna",
]), { minLength: 1, maxLength: 6 }).map((words) => words.join(" "));

// Due phrases and Markdown links that no clean may drop (fb39eaff), plus bare URLs whose paths must never read as trail (350e534e).
const KEPT = [
  "by 2026-12-20", "until 2027-01-05", "tomorrow", "next week", "[due: Friday]", "[due: Friday https://example.com/date]",
  "[guide](https://example.com/g)", "[Spec](<https://example.com/src/spec.ts>)", "[notes](https://example.com/n/a.md)",
];
const URLS = [
  "https://example.com/src/a.ts", "https://app.t3.codes/threads/p/t-1", "http://example.org/docs/x.md", "https://en.wikipedia.org/wiki/Mercury_(planet)",
  "https://example.com/a_(b(r2))", "HTTPS://example.com/Up", "https://example.com/today/notes", "http://[::1]:8080/docs/r2", "https://example.com/export?fields[]=file.ts",
];
const keptPhrase = pick(KEPT);
const bareUrl = pick(URLS);
// Whether `text` says `phrase` as a whole token, so a longer URL never stands in for the original.
const saysWhole = (text: string, phrase: string) => new RegExp(`(?:^|[\\s(])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s)]|[;,.:!?](?:\\s|$))`).test(text) || (!/^https?:/i.test(phrase) && text.includes(phrase));
// The generated phrases a title holds, found without the production helpers.
const generatedPhrases = (title: string, phrases: readonly string[] = [...KEPT, ...URLS]) => phrases.filter((phrase) => title.includes(phrase));

// Engineering trail the post-check must remove.
const hex = fc.tuple(fc.integer({ min: 0, max: 9 }), fc.constantFrom("a", "b", "c", "d", "e", "f"), fc.stringMatching(/^[0-9a-f]{5,10}$/))
  .map(([digit, letter, rest]) => `${digit}${letter}${rest}`);
const trail = fc.oneof(
  hex.map((h) => `merged in ${h}`),
  pick(["on full-t3/fast-list", "on fix/csv-export", "see src/Sidebar.tsx", "349/349 pass", "12 tests pass", "Opus / Sol 9.5 / 9", "r3–r4", "typecheck clean"]),
);
const joiner = pick([" — ", " – ", "; "]);
// Issues outside bare URLs; a URL's path may look like a file path but is owner text.
const issues = (text: string) => itemTextIssues(text.replace(/https?:\/\/[^\s>]+/gi, "URL"));

const ownerClause = fc.tuple(ownerSentence, fc.array(fc.oneof(keptPhrase, bareUrl), { maxLength: 2 })).map(([owner, kept]) => [owner, ...kept].join(" "));
const owned = fc.tuple(ownerClause, fc.option(fc.tuple(pick([" — ", " – "]), ownerSentence))).map(([text, more]) => (more ? `${text}${more[0]}${more[1]}` : text));
const withTrail = fc.tuple(owned, joiner, trail).map(([text, join, tail]) => `${text}${join}${tail}`);

describe("item text post-check", () => {
  test("owner text without trail is never changed", () => {
    fc.assert(fc.property(owned, (text) => {
      expect(cleanItemTitle(text)).toBe(text);
      expect(issues(text)).toEqual([]);
    }));
  });

  test("a trail segment after owner text is cut and the owner text stays exactly as written", () => {
    fc.assert(fc.property(owned, joiner, trail, (text, join, tail) => expect(cleanItemTitle(`${text}${join}${tail}`)).toBe(text)), {
      examples: [["Call the bank; reply to Anna", " — ", "12 tests pass"], ["Show the bars – keep size", " — ", "12 tests pass"]],
    });
  });

  test("a URL that is part of the trail goes with it", () => {
    const trailUrl = pick(["https://github.com/o/r/commit/abc1234def", "https://github.com/o/r/pull/12", "https://ci.example.com/runs/7"]);
    fc.assert(fc.property(owned, joiner, trailUrl, (text, join, url) => {
      const clean = cleanItemTitle(`${text}${join}merged in ${url}, 12 tests pass`);
      expect(clean).toBe(text);
      expect(clean).not.toContain(url);
    }));
  });

  test("trail segments are removed and every due phrase, link and bare URL survives", () => {
    fc.assert(fc.property(withTrail, (text) => {
      const clean = cleanItemTitle(text);
      expect(issues(clean)).toEqual([]);
      for (const phrase of keptPhrases(text)) expect(saysPhrase(clean, phrase)).toBe(true);
      for (const url of text.match(/https?:\/\/[^\s)>;]+/gi) ?? []) expect(clean).toContain(url);
    }), { examples: [["Read the notes — 12 tests pass ([notes](https://example.com/n))"], ["Read the guide — https://example.com/src/a.ts"], ["Show https://example.com/src/a.ts; 12 tests pass"], ["Use https://example.com/a; — keep it for later — 12 tests pass"]] });
  });

  test("a URL is one token: nested parentheses, any scheme case, a glued link, and due words in its path", () => {
    const tricky = pick(["https://example.com/a_(b(r2))", "HTTPS://example.com/Up", "[guide](https://example.com/g)https://example.com/x", "https://example.com/today/notes"]);
    fc.assert(fc.property(ownerSentence, tricky, joiner, trail, (owner, url, join, tail) => {
      const text = `${owner} ${url}`;
      expect(cleanItemTitle(`${text}${join}${tail}`)).toBe(text);
      expect(keptPhrases(text).some((phrase) => /today/i.test(phrase))).toBe(false);
    }));
  });

  test("a due word, a link or URL and a date side by side read once and stay put", () => {
    const span = fc.oneof(bareUrl, keptPhrase.filter((phrase) => phrase.startsWith("[") && !phrase.startsWith("[due")));
    fc.assert(fc.property(ownerSentence, pick(["by", "on", "until"]), span, (owner, word, link) => {
      const text = `${owner} ${word} ${link} 2026-12-20`;
      expect(cleanItemTitle(text)).toBe(text);
      expect(cleanSubPoint(text)).toBe(text);
    }));
  });

  test("cleaning is idempotent", () => {
    fc.assert(fc.property(fc.oneof(owned, withTrail), (text) => {
      const once = cleanItemTitle(text);
      expect(cleanItemTitle(once)).toBe(once);
    }));
  });

  test("a (title) or ([title](<url>)) suffix goes only when it names the item's own source", () => {
    const sourceTitle = pick(["Nav thread", "Budget chat", "Chat about windows"]);
    const url = pick(["https://app.t3.codes/threads/p/t", "https://example.com/g"]);
    fc.assert(fc.property(ownerSentence, sourceTitle, url, fc.boolean(), fc.nat(2), (owner, title, link, own, form) => {
      const suffix = [` (${title})`, ` ([${title}](<${link}>))`, ` ([chat](<${link}>))`][form]!;
      const sources = own ? [form === 2 ? link : title] : ["Other chat"];
      expect(cleanItemTitle(`${owner}${suffix}`, sources)).toBe(own ? owner : `${owner}${suffix}`);
    }));
  });

  test("a sub-point that is a review line or only trail is dropped; an owner fact keeps its phrases", () => {
    const review = fc.tuple(pick(["Council", "Change", "Review", "Commit", "Tests", "Merged as"]), ownerSentence).map(([head, rest]) => `${head}: ${rest}`);
    fc.assert(fc.property(review, (text) => expect(cleanSubPoint(text)).toBeNull()));
    fc.assert(fc.property(trail, (text) => expect(cleanSubPoint(text)).toBeNull()));
    fc.assert(fc.property(trail, pick(URLS), (text, url) => expect(cleanSubPoint(`[${text}](${url})`)).toBeNull()));
    fc.assert(fc.property(pick(["PR 12", "abc1234def", "349/349 pass"]), keptPhrase.filter((phrase) => phrase.startsWith("[") && !phrase.startsWith("[due")), (tail, link) => expect(cleanSubPoint(`${tail}${link}`)).toBeNull()));
    fc.assert(fc.property(owned, (text) => expect(cleanSubPoint(text)).toBe(text)), { examples: [["Read https://example.com/src/a.ts"]] });
    fc.assert(fc.property(withTrail, (text) => {
      const clean = cleanSubPoint(text);
      if (clean === null) return;
      expect(issues(clean)).toEqual([]);
      for (const phrase of keptPhrases(text)) expect(saysPhrase(clean, phrase)).toBe(true);
    }));
  });
});

// Invariants of list cleanup (a1a0f5fe, 17519698, fb39eaff): ids, statuses and headings never change, a title's due phrases and links stay in the title, and tidy is idempotent.
const subPoint = fc.oneof(owned, withTrail, pick(["Note: mine", "Waiting on you: pick a design", "Council: Opus r1 9"]));
const listItem = (kind: "wishes" | "todos") => fc.tuple(
  kind === "wishes" ? pick(["⬜", "🟡", "✅"]) : pick(["[ ]", "[x]", "[/]"]),
  fc.oneof(owned, withTrail),
  fc.stringMatching(/^[0-9a-f]{8}$/),
  fc.array(subPoint, { maxLength: 5 }),
).map(([box, title, itemId, subs]) => [`- ${box} ${title} <!-- pa id=${itemId} -->`, ...subs.map((sub) => `  - ${sub}`)]);
const listFile = (kind: "wishes" | "todos") => fc.tuple(fc.array(fc.oneof(
  { weight: 5, arbitrary: listItem(kind) },
  { weight: 1, arbitrary: pick([["", "## Section", ""], ["", "Plain paragraph.", ""]]) },
), { minLength: 1, maxLength: 8 }), fc.boolean()).map(([blocks, crlf]) => `${blocks.flat().join(crlf ? "\r\n" : "\n")}\n`);
const titles = (text: string) => [...text.matchAll(/^- (?:⬜|🟡|✅|\[[ x/]\]) (.*?) <!-- pa id=(\w+) -->/gmu)].map((m) => [m[2]!, m[1]!] as const);
const structure = (text: string) => text.split(/\r?\n/).flatMap((line) => {
  const row = /^- (⬜|🟡|✅|\[[ x/]\]) .*<!-- pa id=(\w+) -->$/u.exec(line);
  return row ? [`${row[1]} ${row[2]}`] : /^[-\s]/.test(line) ? [] : [line];
});
// Every item, status, heading and paragraph in order, and each item's title still says every phrase it had.
function expectTidied(before: string, after: string, phrases?: readonly string[]) {
  expect(structure(after)).toEqual(structure(before));
  const now = new Map(titles(after));
  for (const [itemId, title] of titles(before)) {
    for (const phrase of generatedPhrases(title, phrases)) expect(saysWhole(now.get(itemId)!, phrase)).toBe(true);
  }
}

describe("list cleanup", () => {
  const kinds = ["wishes", "todos"] as const;
  test.each(kinds)("%s: tidy keeps ids, statuses and headings, every title's kept phrases, and is idempotent", async (kind) => {
    await fc.assert(fc.asyncProperty(listFile(kind), async (text) => {
      const after = await tidyListText(text, kind);
      expectTidied(text, after);
      expect(await tidyListText(after, kind)).toBe(after);
    }), { numRuns: 60 });
  });

  test.each(kinds)("%s: whatever the model returns, a title keeps its due phrases and links and no item status changes", async (kind) => {
    const rewrite = fc.record({ title: fc.oneof(owned, withTrail, pick(["✅ Done", "# Heading", "[x] Finished", "Send it <!-- pa id=ffff0000 -->"])), subPoints: fc.array(subPoint, { maxLength: 5 }) });
    await fc.assert(fc.asyncProperty(listFile(kind), fc.array(rewrite, { minLength: 1, maxLength: 4 }), async (text, rewrites) => {
      const compress: TidyCompress = async (items) => new Map(items.map((item, index) => [item.key, rewrites[index % rewrites.length]!]));
      expectTidied(text, await tidyListText(text, kind, { compress }), KEPT);
    }), { numRuns: 60 });
  });
});
