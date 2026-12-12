import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { formatPaMarker, parseTrailingMarker, stripPaMarkerFromLine } from "../src/core/markers";
import { adoptTodosText } from "../src/todos/adopt";
import { parseTodoLines } from "../src/todos/parser";

// Invariants of the marker grammar, the shared to-do parser and silent adoption (C2 council rounds R1–R18).

const pick = <T>(values: readonly T[]) => fc.constantFrom(...values);
const word = pick(["Ship", "export", "call", "the", "bank", "review", "plan", "notes", "a b", "`code`", "[link](https://example.test)", "*em*"]);
const taskText = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(" "));
// Item ids come from generateItemId or a parsed marker, so they never hold "--".
const id = fc.stringMatching(/^[A-Za-z0-9_-]{4,12}$/).filter((value) => !value.includes("--"));
const markerSuffix = fc.oneof(
  { weight: 3, arbitrary: fc.constant("") },
  { weight: 2, arbitrary: id.map((value) => ` ${formatPaMarker(value)}`) },
  { weight: 1, arbitrary: pick(["dup00001", "dup00002"]).map((value) => ` <!-- pa id=${value} -->`) },
  { weight: 1, arbitrary: fc.nat(999).map((note) => ` <!-- pa:n${note} -->`) },
  { weight: 1, arbitrary: fc.tuple(id, fc.nat(99)).map(([value, note]) => ` ${formatPaMarker(value, { noteId: note, wishIds: ["w1"], wishCoverage: "partial" })}`) },
);

type Block = { lines: string[]; tasks: number; fenced: boolean };
const task = (indent: string) => fc.tuple(pick(["-", "*", "+"]), pick([" ", "x", "X", "/"]), taskText, markerSuffix, pick(["", "", "  ", "\\"]))
  .map(([bullet, box, text, marker, hardBreak]): Block => ({ lines: [`${indent}${bullet} [${box}] ${text}${marker}${hardBreak}`], tasks: 1, fenced: false }));
const block: fc.Arbitrary<Block> = fc.oneof(
  { weight: 6, arbitrary: task("") },
  { weight: 3, arbitrary: fc.tuple(task(""), task("  "), fc.option(task("\t"))).map(([parent, child, more]) => ({
    lines: [...parent.lines, ...child.lines, ...(more?.lines ?? [])], tasks: 2 + (more ? 1 : 0), fenced: false })) },
  { weight: 1, arbitrary: pick(["# Heading", "## Section", "", "", "Plain paragraph text.", "- Non-task bullet", "- [ ]   ", "  - Note: ask first"])
    .map((line) => ({ lines: [line], tasks: 0, fenced: false })) },
  { weight: 1, arbitrary: fc.tuple(pick([["```md", "```"], ["~~~", "~~~"], ["<!--", "-->"]]), task("")).map(([[open, close], inner]) => ({
    lines: ["", open!, ...inner.lines, close!, ""], tasks: 0, fenced: true })) },
);

// A to-do file: blocks separated so each list stays a list, with a chosen line ending and an optional BOM.
const todoFile = fc.tuple(fc.array(block, { minLength: 1, maxLength: 12 }), fc.boolean(), fc.boolean()).map(([blocks, crlf, bom]) => {
  const eol = crlf ? "\r\n" : "\n";
  return { blocks, eol, bom, text: `${bom ? "﻿" : ""}${blocks.flatMap((b) => b.lines).join(eol)}${eol}` };
});

const meaning = (source: string) => parseTodoLines(source).tasks.map(({ line, indent, bullet, box, status, text, marker }) =>
  ({ line, indent, bullet, box, status, text, noteId: marker?.noteId ?? null, wishIds: marker?.wishIds ?? [] }));

describe("marker grammar", () => {
  test("every formatted marker parses back to the same fields and strips to the bare line", () => {
    const options = fc.record({
      noteId: fc.option(fc.nat(10 ** 9)),
      wishIds: fc.array(fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/), { maxLength: 3 }),
      wishCoverage: pick(["full", "partial"] as const),
      extraTokens: fc.array(fc.stringMatching(/^snooze=20\d\d-0[1-9]-1\dT00:00:00Z$/), { maxLength: 1 }),
    });
    fc.assert(fc.property(taskText, id, options, pick(["", "  ", "\\"]), pick(["", "\n", "\r\n"]), (text, value, opts, hardBreak, eol) => {
      const raw = formatPaMarker(value, opts);
      const parsed = parseTrailingMarker(`${text} ${raw}${hardBreak}`);
      const wishIds = [...new Set(opts.wishIds.filter((w) => !w.includes("--")))];
      expect(parsed.marker).toMatchObject({ id: value, noteId: opts.noteId, wishIds, legacy: false, raw, extraTokens: opts.extraTokens,
        wishCoverage: wishIds.length > 0 ? opts.wishCoverage : "full" });
      expect(parsed.bodyBeforeMarker).toBe(text);
      expect(stripPaMarkerFromLine(`﻿- [ ] ${text} ${raw}${hardBreak}${eol}`)).toBe(`- [ ] ${text}${hardBreak}${eol}`);
    }));
  });

  test("malformed markers are plain text", () => {
    const bad = pick(["<!-- pa id=ab -->", "<!-- pa id=abcd--ef -->", "<!-- pa  id=abcd1234 -->", "<!-- pa id=abcd1234 id=abcd1234 -->", "<!-- pa n=4 -->", "<!-- pa:n -->", "<!-- pa id=abcd1234 cov=half -->"]);
    fc.assert(fc.property(taskText, bad, (text, marker) => expect(parseTrailingMarker(`${text} ${marker}`).marker).toBeNull()));
  });
});

describe("to-do parser", () => {
  test("a BOM and CRLF line endings never change what parses", () => {
    fc.assert(fc.property(todoFile, ({ blocks }) => {
      const lf = `${blocks.flatMap((b) => b.lines).join("\n")}\n`;
      expect(meaning(`﻿${lf}`)).toEqual(meaning(lf));
      expect(meaning(lf.replace(/\n/g, "\r\n"))).toEqual(meaning(lf));
    }));
  });

  test("tasks inside code fences and HTML comments never parse; every other task line does", () => {
    fc.assert(fc.property(todoFile, ({ blocks, text }) => {
      expect(parseTodoLines(text).tasks).toHaveLength(blocks.reduce((sum, b) => sum + b.tasks, 0));
    }));
  });
});

describe("silent adoption", () => {
  test("stamps every safe task with a unique id, keeps text, status, note ids and every other byte, and is idempotent", () => {
    fc.assert(fc.property(todoFile, ({ text }) => {
      const before = parseTodoLines(text);
      const adopted = adoptTodosText(text, { nextId: (used) => { let n = used.size; while (used.has(`gen${n}x`)) n++; return `gen${n}x`; } });
      const after = parseTodoLines(adopted.content);
      expect(meaning(adopted.content)).toEqual(meaning(text));

      const ids = after.tasks.flatMap((t) => (t.marker?.id ? [t.marker.id] : []));
      expect(new Set(ids).size).toBe(ids.length);
      const skipped = before.tasks.filter((t) => !t.marker && (t.unsafeMarkerEnd || t.hasHardBreak || t.trailingSpaces.endsWith("\\")));
      expect(ids.length).toBeGreaterThanOrEqual(after.tasks.length - skipped.length);

      const taskLines = new Set(before.tasks.map((t) => t.index));
      const beforeLines = before.lines;
      expect(after.lines).toHaveLength(beforeLines.length);
      after.lines.forEach((line, index) => { if (!taskLines.has(index)) expect(line).toBe(beforeLines[index]!); });
      for (const t of before.tasks) {
        if (t.marker?.id && after.tasks.find((a) => a.index === t.index)?.marker?.id === t.marker.id) expect(after.lines[t.index]).toBe(t.raw);
      }

      const changed = before.tasks.filter((t) => after.lines[t.index] !== t.raw);
      expect(adopted.stamped).toBe(changed.filter((t) => !t.marker).length);
      expect(adopted.upgraded).toBe(changed.filter((t) => t.marker?.legacy).length);
      expect(adopted.deduplicated).toBe(changed.filter((t) => t.marker && !t.marker.legacy).length);
      expect(adopted.changed).toBe(changed.length > 0);

      const again = adoptTodosText(adopted.content);
      expect(again.changed).toBe(false);
      expect(again.content).toBe(adopted.content);
    }), { numRuns: 200 });
  });

  test("of duplicated ids exactly the first copy keeps its id; legacy pa:n markers keep their note id", () => {
    fc.assert(fc.property(todoFile, ({ text }) => {
      const before = parseTodoLines(text).tasks;
      const after = parseTodoLines(adoptTodosText(text).content).tasks;
      const firstSeen = new Set<string>();
      before.forEach((t, i) => {
        const id = t.marker?.id;
        if (!id) return;
        expect(after[i]!.marker?.id === id).toBe(!firstSeen.has(id));
        firstSeen.add(id);
      });
      before.forEach((t, i) => { if (t.marker?.legacy) expect(after[i]!.marker).toMatchObject({ legacy: false, noteId: t.marker.noteId }); });
    }));
  });
});
