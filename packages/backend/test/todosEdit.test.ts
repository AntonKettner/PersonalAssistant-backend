import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTodosFile } from "../src/todos/todosFile";
import { applyItemsToTodoFile } from "../src/core/writer";
import { adoptTodosText } from "../src/todos/adopt";
import { listTodos, parseTodos, readTodos, todosRevision } from "../src/todos/todos";
import { applyTodoEdit, createRevisionSnapshots, createTodoSessions, listsAsEdited, TodoEditError, writeTodoEdit } from "../src/todos/todosEdit";

const file = [
  "# Todos",
  "",
  "- [ ] Deploy to Testing <!-- pa:n52 -->",
  "- [x] Rotate keys <!-- pa:n52 -->",
  "- [ ] Written by hand",
  "```",
  "- [ ] not a task",
  "```",
  "",
  "Notes below.",
  "",
].join("\n");

const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof TodoEditError) return error.code;
    throw error;
  }
  return "ok";
};

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("todo edits", () => {
  test("ticking and rewriting keep the meeting marker and every other line", () => {
    const ticked = applyTodoEdit(file, { type: "set", line: 3, current: "Deploy to Testing", done: true });
    expect(ticked.split("\n")[2]).toBe("- [x] Deploy to Testing <!-- pa:n52 -->");
    const reopened = applyTodoEdit(ticked, { type: "set", line: 4, current: "Rotate keys", done: false, text: "Rotate  the\nkeys " });
    expect(reopened.split("\n")[3]).toBe("- [ ] Rotate the keys <!-- pa:n52 -->");
    expect(reopened.split("\n").filter((_, index) => index !== 2 && index !== 3)).toEqual(file.split("\n").filter((_, index) => index !== 2 && index !== 3));
  });

  test("fenced lines are never to-dos and never edited, whatever the fence looks like", () => {
    const fences = [
      ["```", "```"], ["~~~", "~~~"], ["````", "````"], ["   ```", "```"], ["```ts", "```"], ["```", "`````"],
      ["\uFEFF```", "```"], ["~~~~", "~~~~ "],
    ];
    for (const [open, close] of fences) {
      const file = `${open}\n- [ ] Fenced\n\`\`\`x\n${close}\n- [ ] Real\n`;
      expect([open, parseTodos(file, () => null).map(({ text }) => text)]).toEqual([open, ["Real"]]);
      expect(code(() => applyTodoEdit(file, { type: "set", line: 2, current: "Fenced", done: true }))).toBe("stale");
    }
    const breaks = "- [ ] Call\u2028Friday\n- [ ] Ask\u2029later\n";
    expect(parseTodos(breaks, () => null).map(({ text }) => text)).toEqual(["Call\u2028Friday", "Ask\u2029later"]);
    expect(applyTodoEdit(breaks, { type: "set", line: 1, current: "Call\u2028Friday", done: true })).toBe(breaks.replace("[ ]", "[x]"));
  });

  test("a tick changes only the box; text may hold arrows but never a comment", () => {
    expect(applyTodoEdit("- [ ] Line break  \n", { type: "set", line: 1, current: "Line break", done: true })).toBe("- [x] Line break  \n");
    expect(applyTodoEdit("", { type: "add", text: "Migrate A --> B" })).toBe("- [ ] Migrate A --> B\n");
  });

  test("deletes only the task line", () => {
    expect(applyTodoEdit(file, { type: "delete", line: 5, current: "Written by hand" })).toBe(file.replace("- [ ] Written by hand\n", ""));
  });

  test("an add after a to-do goes right after it (and its sub-points), in its section", () => {
    const sections = ["### Travel", "- [ ] Pack bag", "  - [ ] socks", "- [ ] Book train", "", "### Hotel", "- [ ] Call hotel", ""].join("\n");
    const added = applyTodoEdit(sections, { type: "add", text: "Buy adapter plug", after: { line: 2, current: "Pack bag" } });
    expect(added.split("\n").slice(1, 5)).toEqual(["- [ ] Pack bag", "  - [ ] socks", "- [ ] Buy adapter plug", "- [ ] Book train"]);
    expect(listsAsEdited(sections, added, { type: "add", text: "Buy adapter plug", after: { line: 2, current: "Pack bag" } })).toBe(true);
    expect(listsAsEdited(sections, applyTodoEdit(sections, { type: "add", text: "Buy adapter plug" }), { type: "add", text: "Buy adapter plug", after: { line: 2, current: "Pack bag" } })).toBe(false);
    expect(code(() => applyTodoEdit(sections, { type: "add", text: "X", after: { line: 2, current: "Book train" } }))).toBe("stale");
    const dir = mkdtempSync(join(tmpdir(), "todo-after-"));
    const path = join(dir, "TODOS.md");
    writeFileSync(path, sections);
    const applied: string[] = [];
    expect(writeTodoEdit(path, path, todosRevision(path, sections), { type: "add", text: "Buy adapter plug", category: "app", after: { line: 2, current: "Pack bag" } }, () => {}, { onApplied: (info) => applied.push(info.text) })).toBe("ok");
    expect(readFileSync(path, "utf8").split("\n")[3]).toMatch(/^- \[ \] Buy adapter plug <!-- pa id=\w+ cat=app -->$/);
    expect(applied).toEqual(["Buy adapter plug"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("an add after a sub-point goes right after it, before its later siblings", () => {
    const nested = ["- [ ] Pack bag", "  - [ ] socks", "  - [ ] shoes", "- [ ] Book train", ""].join("\n");
    const edit = { type: "add", text: "Charger", after: { line: 2, current: "socks" } } as const;
    const added = applyTodoEdit(nested, edit);
    expect(added.split("\n").slice(0, 4)).toEqual(["- [ ] Pack bag", "  - [ ] socks", "  - [ ] Charger", "  - [ ] shoes"]);
    expect(listsAsEdited(nested, added, edit)).toBe(true);
  });

  test("adds after the last task outside fences, or starts a list", () => {
    expect(applyTodoEdit(file, { type: "add", text: "Call back" }).split("\n").slice(4, 7)).toEqual(["- [ ] Written by hand", "- [ ] Call back", "```"]);
    expect(applyTodoEdit("# Todos\n", { type: "add", text: "First" })).toBe("# Todos\n\n- [ ] First\n");
    expect(applyTodoEdit("", { type: "add", text: "First" })).toBe("- [ ] First\n");
  });

  test("adds a meeting to-do with a fresh marker that survives adoption and edits", () => {
    const source = "- [ ] Existing <!-- pa id=existing n=9 -->\r\n- [ ] Unmarked\r\n";
    const edit = { type: "add", text: "Review  the\nchecklist", noteId: Number.MAX_SAFE_INTEGER } as const;
    const next = applyTodoEdit(source, edit);
    const added = parseTodos(next, () => null).at(-1)!;
    expect(added).toMatchObject({ text: "Review the checklist", source: { noteId: edit.noteId } });
    expect(added.id).toMatch(/^[a-f0-9]{8}$/);
    const marker = `<!-- pa id=${added.id} n=${edit.noteId} -->`;
    expect(next).toBe(`${source}- [ ] Review the checklist ${marker}\r\n`);
    expect(listsAsEdited(source, next, edit)).toBe(true);
    expect(listsAsEdited(source, next, edit, added.id)).toBe(true);
    expect(listsAsEdited(source, next.replace(added.id, "unexpected"), edit, added.id)).toBe(false);
    for (const bad of [next.replace(marker, ""), next.replace(added.id, "existing"), next.replace(String(edit.noteId), "7")]) {
      expect(listsAsEdited(source, bad, edit)).toBe(false);
    }
    const adopted = adoptTodosText(next);
    expect(adopted.stamped).toBe(1);
    expect(parseTodos(adopted.content, () => null).at(-1)).toEqual(added);
    const done = applyTodoEdit(adopted.content, { type: "set", line: added.line, current: added.text, done: true, text: "Reviewed" });
    expect(parseTodos(done, () => null).at(-1)).toEqual({ ...added, text: "Reviewed", status: "done", done: true });
    for (const noteId of [0, -2, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(code(() => applyTodoEdit(source, { ...edit, noteId }))).toBe("unsupported");
    }
  });

  test("keeps CRLF line endings", () => {
    const crlf = "- [ ] One <!-- pa:n1 -->\r\n- [ ] Two\r\n";
    expect(applyTodoEdit(crlf, { type: "set", line: 1, current: "One", done: true })).toBe("- [x] One <!-- pa:n1 -->\r\n- [ ] Two\r\n");
    expect(applyTodoEdit(crlf, { type: "add", text: "Three" })).toBe(`${crlf.trimEnd()}\r\n- [ ] Three\r\n`);
    expect(applyTodoEdit("```\r\ncode\r\n```  \r\n", { type: "add", text: "First" })).toBe("```\r\ncode\r\n```  \r\n\r\n- [ ] First\r\n");
  });

  test("refuses a moved or changed task, fenced lines, markers in text and unclosed fences", () => {
    expect(code(() => applyTodoEdit(file, { type: "set", line: 4, current: "Deploy to Testing", done: true }))).toBe("stale");
    expect(code(() => applyTodoEdit(file, { type: "delete", line: 7, current: "not a task" }))).toBe("stale");
    expect(code(() => applyTodoEdit(file, { type: "delete", line: 99, current: "x" }))).toBe("stale");
    expect(code(() => applyTodoEdit(file, { type: "add", text: "Fake <!-- pa:n9 -->" }))).toBe("unsupported");
    expect(code(() => applyTodoEdit(file, { type: "set", line: 5, current: "Written by hand", text: "a <!-- b" }))).toBe("unsupported");
    expect(code(() => applyTodoEdit(file, { type: "set", line: 5, current: "Written by hand", text: "   " }))).toBe("unsupported");
    expect(code(() => applyTodoEdit("- [ ] A\n```\n", { type: "add", text: "B" }))).toBe("unsupported");
    const bomFence = "\uFEFF````\n- [ ] Sample only\n```\n````\n- [ ] Real\n";
    expect(parseTodos(bomFence, () => null).map(({ text }) => text)).toEqual(["Real"]);
    expect(code(() => applyTodoEdit(bomFence, { type: "delete", line: 2, current: "Sample only" }))).toBe("stale");
  });

  test("writes only against the revision it was made for and never past the size the list reads", () => {
    const path = join(tempDir("pa-todos-"), "README.md");
    const ok = () => {};
    writeFileSync(path, "- [ ] One\n");
    expect(writeTodoEdit(path, path, "other", { type: "add", text: "Two" }, ok)).toBe("stale");
    expect(writeTodoEdit(path, "/elsewhere.md", todosRevision(path, "- [ ] One\n"), { type: "add", text: "Two" }, ok)).toBe("stale");
    expect(writeTodoEdit(path, path, todosRevision(path, "- [ ] One\n"), { type: "add", text: "Two" }, ok)).toBe("ok");
    expect(readFileSync(path, "utf8")).toBe("- [ ] One\n- [ ] Two\n");
    const full = `- [ ] ${"x".repeat(1024 * 1024 - 10)}\n`;
    writeFileSync(path, full);
    expect(writeTodoEdit(path, path, todosRevision(path, full), { type: "add", text: "One more" }, ok)).toBe("unsupported");
    expect(readFileSync(path, "utf8")).toBe(full);
    const latin = Buffer.concat([Buffer.from("- [ ] A\n"), Buffer.from([0xe9]), Buffer.from("\n")]);
    writeFileSync(path, latin);
    expect(writeTodoEdit(path, path, todosRevision(path, latin.toString()), { type: "set", line: 1, current: "A", done: true }, ok)).toBe("unsupported");
    expect(readFileSync(path).equals(latin)).toBe(true);
  });

  test("the list calls a file editable exactly when an edit on it can be written", () => {
    const dir = tempDir("pa-todos-agree-");
    const files: [string, Buffer][] = [
      ["plain", Buffer.from("- [ ] A\n")],
      ["crlf", Buffer.from("- [ ] A\r\n")],
      ["bom", Buffer.from("\uFEFF# T\n- [ ] A\n")],
      ["invalid byte", Buffer.concat([Buffer.from("- [ ] A\n"), Buffer.from([0xe9]), Buffer.from("\n")])],
      ["replacement char", Buffer.from("- [ ] A\nx \uFFFD\n")],
      ["lone CR", Buffer.from("- [ ] A\r \r")],
    ];
    for (const [name, bytes] of files) {
      const path = join(dir, `${name}.md`);
      writeFileSync(path, bytes);
      const [listed] = listTodos([{ projectId: name, name, root: dir, todosPath: `${name}.md` }], {
        target: () => ({ path, redirected: false }),
        read: readTodos,
        meeting: () => null,
      });
      const result = writeTodoEdit(path, path, listed!.revision!, { type: "set", line: 1, current: "A", done: true }, () => {});
      expect([name, listed!.editable]).toEqual([name, result !== "unsupported"]);
      if (!listed!.editable) expect(readFileSync(path).equals(bytes)).toBe(true);
    }
    for (const text of ["bad \uFFFD", "half \ud83d"]) {
      const path = join(dir, "typed.md");
      writeFileSync(path, "- [ ] A\n");
      expect(writeTodoEdit(path, path, todosRevision(path, "- [ ] A\n"), { type: "add", text }, () => {})).toBe("unsupported");
      expect(readTodos(path)!.editable).toBe(true);
    }
  });

  test("every edit on every file shape touches only its own line", () => {
    const shapes = [
      ["# Todos", "", "- [ ] Deploy  <!-- pa:n52 -->", "- [x] Rotate keys  ", "```", "- [ ] fenced", "```  ", "", "Notes."],
      ["- [ ] Only <!-- pa:n1 -->"],
      ["Intro", "- [ ] One", "  - [ ] nested", "- [X] Two <!-- pa:n2 -->"],
      ["# Notes", "", "", ""],
      ["Just prose  "],
    ];
    const list = (text: string) => parseTodos(text, () => null).map(({ text: item, done }) => [item, done]);
    let cases = 0;
    for (const newline of ["\n", "\r\n"]) {
      for (const final of [true, false]) {
        for (const shape of shapes) {
          const source = shape.join(newline) + (final ? newline : "");
          const before = source.split(/(?<=\n)/);
          const items = parseTodos(source, () => null);
          const edits: { edit: Parameters<typeof applyTodoEdit>[1]; expect: (string | boolean)[][] }[] = [
            { edit: { type: "add", text: "Added" }, expect: [...list(source), ["Added", false]] },
            ...items.flatMap(({ line, text, done }, at) => [
              { edit: { type: "set" as const, line, current: text, done: !done },
                expect: list(source).map((row, i) => (i === at ? [text, !done] : row)) },
              { edit: { type: "set" as const, line, current: text, text: "Renamed" },
                expect: list(source).map((row, i) => (i === at ? ["Renamed", done] : row)) },
              { edit: { type: "delete" as const, line, current: text }, expect: list(source).filter((_, i) => i !== at) },
            ]),
          ];
          for (const { edit, expect: rows } of edits) {
            cases++;
            const result = applyTodoEdit(source, edit);
            const after = result ? result.split(/(?<=\n)/) : [];
            expect(list(result)).toEqual(rows);
            // A file with no line break yet shows no style, so a new one is LF.
            const style = source.includes("\r\n") ? "\r\n" : "\n";
            const ends = (line: string) => line.endsWith(style) && !(style === "\n" && line.endsWith("\r\n"));
            expect(after.every((line, i) => ends(line) || (!final && i === after.length - 1))).toBe(true);
            if (edit.type === "add" && !items.length) {
              expect(result.startsWith(source)).toBe(true);
              expect([0, 1, 2].map((n) => style.repeat(n) + "- [ ] Added" + style)).toContain(result.slice(source.length));
            } else if (edit.type === "add") {
              const at = after.findIndex((line) => line.startsWith("- [ ] Added"));
              expect(after.filter((_, i) => i !== at).map((line, i) => (i === at - 1 ? line.replace(/\r?\n$/, "") : line)))
                .toEqual(before.map((line, i) => (i === at - 1 ? line.replace(/\r?\n$/, "") : line)));
            } else {
              const index = edit.line - 1;
              const kept = edit.type === "delete" ? after : after.filter((_, i) => i !== index);
              expect(kept).toEqual(before.filter((_, i) => i !== index));
              if (edit.type === "set" && edit.text === undefined) {
                const boxEnd = before[index]!.indexOf("]") + 1;
                expect(after[index]!.slice(boxEnd)).toBe(before[index]!.slice(boxEnd));
                expect(after[index]!.slice(0, boxEnd - 2)).toBe(before[index]!.slice(0, boxEnd - 2));
              }
              if (edit.type === "set") expect(/<!-- pa(?::n\d+| id=[A-Za-z0-9_-]+(?: n=\d+)?) -->/.exec(after[index]!)?.[0]).toBe(/<!-- pa(?::n\d+| id=[A-Za-z0-9_-]+(?: n=\d+)?) -->/.exec(before[index]!)?.[0]);
            }
          }
        }
      }
    }
    expect(cases).toBeGreaterThan(60);
  });

  test("seeded byte-level writes refuse with the file untouched or change exactly one line", () => {
    const dir = tempDir("pa-todos-bytes-");
    let seed = 20261203;
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % n;
    };
    const atoms = ["- [ ] Task", "- [x] Done <!-- pa:n3 -->", "- [ ] Spaced  ", "```", "prose", "", "ünïcödé ✓", "- [ ] 日本 <!-- pa:n12 -->", "- [X] Big X", "x \uFFFD",
      "\uFEFF```", "- [ ]  <!-- pa:n7 -->", "- [ ]   "];
    const ends = ["\n", "\r\n", "\r", ""];
    const texts = ["Neu ✓", "Renamed", "bad \uFFFD", "half \ud83d"];
    const seen = { atoms: new Set<number>(), ends: new Set<number>(), bom: new Set<boolean>() };
    const written = { add: 0, tick: 0, text: 0, delete: 0 };
    const segments = (bytes: Buffer) => bytes.toString("latin1").split(/(?<=\n)/).filter(Boolean);
    for (let run = 0; run < 600; run++) {
      const lines = Array.from({ length: 1 + rand(7) }, () => {
        const [atom, end] = [rand(atoms.length), rand(ends.length)];
        seen.atoms.add(atom);
        seen.ends.add(end);
        return atoms[atom]! + ends[end]!;
      });
      const bom = rand(8) === 0;
      seen.bom.add(bom);
      const parts = [Buffer.from((bom ? "\uFEFF" : "") + lines.join(""))];
      if (rand(10) === 0) parts.push(Buffer.from([0xe9]), Buffer.from("\n"));
      const before = Buffer.concat(parts);
      let items: ReturnType<typeof parseTodos> = [];
      try {
        items = parseTodos(before.toString(), () => null);
      } catch {}
      const text = texts[rand(texts.length)]!;
      const edits: [keyof typeof written, Parameters<typeof writeTodoEdit>[3]][] = [
        ["add", { type: "add", text }],
        ...items.flatMap(({ line, text: current, done }): typeof edits => [
          ["tick", { type: "set", line, current, done: !done }],
          ["text", { type: "set", line, current, text }],
          ["delete", { type: "delete", line, current }],
        ]),
      ];
      for (const [kind, edit] of edits) {
        const path = join(dir, `${run}-${kind}.md`);
        writeFileSync(path, before);
        const result = writeTodoEdit(path, path, todosRevision(path, before.toString()), edit, () => {});
        const after = readFileSync(path);
        if (result !== "ok") {
          expect(after.equals(before)).toBe(true);
          continue;
        }
        written[kind]++;
        expect(after.toString()).not.toContain("\uFFFD");
        const [b, a] = [segments(before), segments(after)];
        let head = 0;
        while (head < b.length && head < a.length && b[head] === a[head]) head++;
        let tail = 0;
        while (tail < b.length - head && tail < a.length - head && b[b.length - 1 - tail] === a[a.length - 1 - tail]) tail++;
        const [gone, added] = [b.slice(head, b.length - tail), a.slice(head, a.length - tail)];
        expect(gone.length).toBeLessThanOrEqual(1);
        // Besides the one changed line, only a terminator for the old last line or blank lines before a first task appear.
        const changed = added.filter((line) => !/^\r?\n$/.test(line) && !(edit.type === "add" && [`${gone[0]}\n`, `${gone[0]}\r\n`].includes(line)));
        expect(changed.length).toBe(edit.type === "delete" ? 0 : 1);
        expect(changed.every((line) => /^(?:\xef\xbb\xbf)?[ \t]*[-*+] \[[ xX]\] /.test(line))).toBe(true);
      }
    }
    expect([seen.atoms.size, seen.ends.size, seen.bom.size]).toEqual([atoms.length, ends.length, 2]);
    for (const count of Object.values(written)) expect(count).toBeGreaterThan(50);
  });

  test("an edit that would change what another line means is refused, file untouched", () => {
    const dir = tempDir("pa-todos-meaning-");
    const cases: [string, Parameters<typeof writeTodoEdit>[3]][] = [
      ["- [ ] Remove\n\uFEFF```\n- [ ] Keep\n", { type: "delete", line: 1, current: "Remove" }],
      ["- [ ] Remove\n\uFEFF```\n- [ ] Keep\n```\n- [ ] After\n", { type: "delete", line: 1, current: "Remove" }],
      ["- [ ]  <!-- pa:n7 -->\n- [ ] Real\n", { type: "delete", line: 1, current: "" }],
      ["- [ ]   \n- [ ] Real\n", { type: "set", line: 1, current: "", done: true }],
      ["- [ ] <!-- pa:n7 -->\n- [ ] Real\n", { type: "set", line: 1, current: "<!-- pa:n7 -->", text: "Rewritten" }],
    ];
    for (const [text, edit] of cases) {
      const path = join(dir, "README.md");
      writeFileSync(path, text);
      expect(writeTodoEdit(path, path, todosRevision(path, text), edit, () => {})).not.toBe("ok");
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    expect(parseTodos("- [ ] <!-- pa:n7 -->\n- [ ] Real\n", () => null).map(({ text }) => text)).toEqual(["Real"]);
    const blank = "- [ ]   \n\nNotes.\n";
    expect(applyTodoEdit(blank, { type: "add", text: "Added" })).toBe(`${blank}\n- [ ] Added\n`);
    expect(listsAsEdited(blank, `${blank}\n- [ ] Added\n`, { type: "add", text: " Added " })).toBe(true);
  });

  test("a session lives until it ends or idles out, and nothing revives it", () => {
    let now = 0;
    const sessions = createTodoSessions(() => now);
    expect(sessions.begin("s1")).toBe("ok");
    expect(sessions.begin("s1")).toBe("exists");
    now = 4 * 60_000;
    expect(sessions.renew("s1")).toBe(true);
    now = 8 * 60_000;
    expect(sessions.renew("s1")).toBe(true);
    now = 14 * 60_000;
    expect(sessions.renew("s1")).toBe(false);
    expect(sessions.begin("s1")).toBe("ok");
    sessions.end("s1");
    expect(sessions.renew("s1")).toBe(false);
  });
});

describe("snooze marker token", () => {
  const marked = "- [ ] Call Ana  <!-- pa id=abcd1234 n=7 future=x -->\r\n- [ ] Plain one\n";

  test("waiting is independent of status, adopts unmarked tasks and survives a rename", () => {
    const set = { type: "set", line: 2, current: "Plain one", waitingOnUser: true } as const;
    const next = applyTodoEdit(marked, set);
    expect(listsAsEdited(marked, next, set)).toBe(true);
    expect(parseTodos(next, () => null)[1]?.waitingOnUser).toBe(true);
    const changed = applyTodoEdit(next, { type: "set", line: 2, current: "Plain one", text: "Renamed", status: "partly" });
    const clear = { type: "set", line: 2, current: "Renamed", waitingOnUser: false } as const;
    expect(parseTodos(changed, () => null)[1]?.waitingOnUser).toBe(true);
    const cleared = applyTodoEdit(changed, clear);
    expect(listsAsEdited(changed, cleared, clear)).toBe(true);
    expect(parseTodos(cleared, () => null)[1]?.waitingOnUser).toBeFalsy();
    expect(cleared).toContain("waiting=0");
  });

  test("waiting on someone stores the name, excludes waiting for you and reads older tags", () => {
    const set = { type: "set", line: 2, current: "Plain one", waitingOn: "Ana-Lena  Ruiz" } as const;
    const next = applyTodoEdit(marked, set);
    expect(listsAsEdited(marked, next, set)).toBe(true);
    expect(next).toMatch(/Plain one <!-- pa id=[0-9a-f]{8} waitOn=Ana%2DLena%20Ruiz -->/);
    expect(parseTodos(next, () => null)[1]?.waitingOn).toBe("Ana-Lena Ruiz");
    const mine = { type: "set", line: 2, current: "Plain one", waitingOnUser: true } as const;
    const flipped = applyTodoEdit(next, mine);
    expect(listsAsEdited(next, flipped, mine)).toBe(true);
    expect(parseTodos(flipped, () => null)[1]).toMatchObject({ waitingOnUser: true });
    expect(parseTodos(flipped, () => null)[1]?.waitingOn).toBeUndefined();
    const back = { type: "set", line: 2, current: "Plain one", waitingOn: "" } as const;
    const unnamed = applyTodoEdit(flipped, back);
    expect(listsAsEdited(flipped, unnamed, back)).toBe(true);
    expect(unnamed).toContain("waiting=0 waitOn=? -->");
    expect(parseTodos(unnamed, () => null)[1]).toMatchObject({ waitingOn: "" });
    expect(applyTodoEdit(unnamed, { type: "set", line: 2, current: "Plain one", waitingOn: null })).not.toContain("waitOn=");
    const meeting = applyTodoEdit(marked, { type: "set", line: 1, current: "Call Ana", waitingOn: "Ana" });
    expect(meeting).toContain("future=x waitOn=Ana waitOnEdit=1 -->");
    const legacy = "- [ ] [waiting on Finance] Review the PRs <!-- pa id=abcd1234 n=7 -->\n";
    expect(parseTodos(legacy, () => null)[0]?.waitingOn).toBe("Finance");
    const converted = { type: "set", line: 1, current: "[waiting on Finance] Review the PRs", text: "Review the PRs", waitingOn: "Finance" } as const;
    const after = applyTodoEdit(legacy, converted);
    expect(listsAsEdited(legacy, after, converted)).toBe(true);
    expect(after).toBe("- [ ] Review the PRs <!-- pa id=abcd1234 n=7 waitOn=Finance waitOnEdit=1 -->\n");
  });

  test("sets, replaces and clears snooze= while every other byte stays", () => {
    const set = applyTodoEdit(marked, { type: "set", line: 1, current: "Call Ana", snoozedUntil: "2026-12-10T09:00:00.000Z" });
    expect(set).toBe("- [ ] Call Ana  <!-- pa id=abcd1234 n=7 future=x snooze=2026-12-10T09:00:00Z -->\r\n- [ ] Plain one\n");
    const moved = applyTodoEdit(set, { type: "set", line: 1, current: "Call Ana", snoozedUntil: "2026-12-11T10:30:00Z" });
    expect(moved).toContain("future=x snooze=2026-12-11T10:30:00Z -->\r\n");
    expect(applyTodoEdit(moved, { type: "set", line: 1, current: "Call Ana", snoozedUntil: null })).toBe(marked);
    expect(listsAsEdited(marked, set, { type: "set", line: 1, current: "Call Ana", snoozedUntil: "2026-12-10T09:00:00Z" })).toBe(true);
  });

  test("stamps an id on an unmarked task and lists snoozedUntil", () => {
    const edit = { type: "set", line: 2, current: "Plain one", snoozedUntil: "2026-12-10T09:00:00Z" } as const;
    const next = applyTodoEdit(marked, edit);
    expect(next).toMatch(/^- \[ \] Plain one <!-- pa id=[0-9a-f]{8} snooze=2026-12-10T09:00:00Z -->\n$/m);
    expect(listsAsEdited(marked, next, edit)).toBe(true);
    const items = parseTodos(next, () => null);
    expect(items.map((item) => item.snoozedUntil ?? null)).toEqual([null, "2026-12-10T09:00:00Z"]);
    expect(applyTodoEdit(marked, { type: "set", line: 2, current: "Plain one", snoozedUntil: null })).toBe(marked);
  });

  test("keeps the snooze when the text or status changes", () => {
    const set = applyTodoEdit(marked, { type: "set", line: 1, current: "Call Ana", snoozedUntil: "2026-12-10T09:00:00Z" });
    const done = applyTodoEdit(set, { type: "set", line: 1, current: "Call Ana", done: true, text: "Call Ana back" });
    expect(done.split("\r\n")[0]).toBe("- [x] Call Ana back  <!-- pa id=abcd1234 n=7 future=x snooze=2026-12-10T09:00:00Z -->");
  });
});

describe("category marker token", () => {
  const marked = "## Server\n\n- [ ] Call Ana  <!-- pa id=abcd1234 n=7 snooze=2026-12-10T09:00:00Z -->\n- [ ] Plain one\n";

  test("sets, replaces and clears cat= beside the snooze, and lists category and heading", () => {
    const set = applyTodoEdit(marked, { type: "set", line: 3, current: "Call Ana", category: "infra" });
    expect(set.split("\n")[2]).toBe("- [ ] Call Ana  <!-- pa id=abcd1234 n=7 snooze=2026-12-10T09:00:00Z cat=infra catEdit=1 -->");
    expect(listsAsEdited(marked, set, { type: "set", line: 3, current: "Call Ana", category: "infra" })).toBe(true);
    const moved = applyTodoEdit(set, { type: "set", line: 3, current: "Call Ana", category: "people" });
    expect(moved).toContain("snooze=2026-12-10T09:00:00Z catEdit=1 cat=people -->");
    expect(applyTodoEdit(moved, { type: "set", line: 3, current: "Call Ana", category: null })).toBe(marked.replace(" -->", " catEdit=1 -->"));
    expect(parseTodos(set, () => null).map(({ category, heading }) => [category ?? null, heading ?? null])).toEqual([["infra", "Server"], [null, "Server"]]);
  });

  test("stamps an id on an unmarked task", () => {
    const edit = { type: "set", line: 4, current: "Plain one", category: "app" } as const;
    const next = applyTodoEdit(marked, edit);
    expect(next).toMatch(/^- \[ \] Plain one <!-- pa id=[0-9a-f]{8} cat=app -->$/m);
    expect(listsAsEdited(marked, next, edit)).toBe(true);
  });

  test("an add carries its category in a new marker", () => {
    const edit = { type: "add", text: "New one", category: "people" } as const;
    const next = applyTodoEdit(marked, edit);
    expect(next).toMatch(/\n- \[ \] New one <!-- pa id=[0-9a-f]{8} cat=people -->\n$/);
    expect(listsAsEdited(marked, next, edit)).toBe(true);
    expect(applyTodoEdit(marked, { type: "add", text: "New one", category: null })).toBe(`${marked}- [ ] New one\n`);
  });

  test("a heading keeps a trailing # and inner underscores, and drops closing #s and edge emphasis", () => {
    const text = "## C#\n- [ ] A\n## **snake_case cleanup** ##\n- [ ] B\n";
    expect(parseTodos(text, () => null).map((item) => item.heading)).toEqual(["C#", "snake_case cleanup"]);
  });

  test("a heading in a fence or the file title is no topic", () => {
    const text = "# To-dos\n\n- [ ] First\n\n```\n## Not a heading\n```\n\n- [ ] Second\n";
    expect(parseTodos(text, () => null).map((item) => item.heading ?? null)).toEqual([null, null]);
  });
});

describe("snooze keeps every byte but its token", () => {
  test("an [X] box, zero-padded note id, wish order and cov=full survive set and clear", () => {
    const line = "- [X] Ship it\\  <!-- pa n=007 id=abcd1234 w=b,a cov=full -->\n";
    const set = applyTodoEdit(line, { type: "set", line: 1, current: "Ship it\\", snoozedUntil: "2026-12-10T09:00:00Z" });
    expect(set).toBe("- [X] Ship it\\  <!-- pa n=007 id=abcd1234 w=b,a cov=full snooze=2026-12-10T09:00:00Z -->\n");
    expect(applyTodoEdit(set, { type: "set", line: 1, current: "Ship it\\", snoozedUntil: null })).toBe(line);
  });

  test("a legacy pa:n marker gets an id so it can hold the snooze", () => {
    const next = applyTodoEdit("- [ ] Old <!-- pa:n52 -->\n", { type: "set", line: 1, current: "Old", snoozedUntil: "2026-12-10T09:00:00Z" });
    expect(next).toMatch(/^- \[ \] Old <!-- pa id=[0-9a-f]{8} n=52 snooze=2026-12-10T09:00:00Z -->\n$/);
  });

  test("an edit against the revision from before a snooze change is stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-snooze-"));
    const path = join(dir, "todos.md");
    const ok = () => {};
    writeFileSync(path, "- [ ] Call <!-- pa id=abcd1234 -->\n");
    const snapshots = createRevisionSnapshots();
    const first = readFileSync(path, "utf8");
    snapshots.record(path, todosRevision(path, first), first);
    const oldRevision = todosRevision(path, first);
    const snooze = { type: "set", line: 1, current: "Call", snoozedUntil: "2026-12-10T09:00:00Z" } as const;
    expect(writeTodoEdit(path, path, oldRevision, snooze, ok, { snapshots })).toBe("ok");
    const clear = { type: "set", line: 1, current: "Call", snoozedUntil: null } as const;
    expect(writeTodoEdit(path, path, oldRevision, clear, ok, { snapshots })).toBe("stale");
    expect(readFileSync(path, "utf8")).toContain("snooze=2026-12-10T09:00:00Z");
    rmSync(dir, { recursive: true, force: true });
  });
});

test("a first snooze stamps its marker exactly as adoption would, and refuses where adoption would", () => {
  const next = applyTodoEdit("- [X] Plain \t\n", { type: "set", line: 1, current: "Plain", snoozedUntil: "2026-12-10T09:00:00Z" });
  expect(next).toMatch(/^- \[X\] Plain <!-- pa id=[0-9a-f]{8} snooze=2026-12-10T09:00:00Z -->\n$/);
  const referenceLink = "- [ ] Review [design\n  doc]\n\n[design doc]: https://example.com\n";
  expect(code(() => applyTodoEdit(referenceLink, { type: "set", line: 1, current: "Review [design", snoozedUntil: "2026-12-10T09:00:00Z" }))).toBe("unsupported");
  const openTag = "- [ ] Fix <span\n  class=\"x\">bug</span>\n";
  expect(code(() => applyTodoEdit(openTag, { type: "set", line: 1, current: "Fix <span", snoozedUntil: "2026-12-10T09:00:00Z" }))).toBe("unsupported");
});

test("strict file revisions reject a moved target before logging while desktop snapshots still resolve it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-strict-"));
  try {
    const path = join(dir, "todos.md");
    const first = "- [ ] Call <!-- pa id=abcd1234 -->\n";
    const revision = todosRevision(path, first);
    const snapshots = createRevisionSnapshots();
    snapshots.record(path, revision, first);
    const moved = "# Tasks\n" + first;
    writeFileSync(path, moved);
    const edit = { type: "set", line: 1, current: "Call", status: "done" } as const;
    let logged = false;
    expect(writeTodoEdit(path, path, revision, edit, () => {}, {
      strictRevision: true, snapshots, beforeWriteLog: () => { logged = true; },
    })).toBe("stale");
    expect(logged).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(moved);
    expect(writeTodoEdit(path, path, revision, edit, () => {}, { snapshots })).toBe("ok");
    expect(readFileSync(path, "utf8")).toContain("[x] Call");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a duplicate in the board never tombstones the surviving ID", () => {
  const path = join(tempDir("pa-duplicate-"), "todos.md");
  const owner = "- [ ] Keep <!-- pa id=kept0001 -->\n";
  const before = owner + "- [ ] Copy <!-- pa id=kept0001 -->\n";
  writeFileSync(path, before);
  const ids: string[] = [];
  expect(writeTodoEdit(path, path, todosRevision(path, before), { type: "delete", line: 2, current: "Copy" },
    () => {}, { onApplied: info => ids.push(info.itemId) })).toBe("ok");
  expect(readFileSync(path, "utf8")).toBe(owner);
  expect(ids[0]).toStartWith("deleted-");
});

test("sheet and board edits use the same history eligibility and file ownership", () => {
  for (const board of [false, true]) {
    for (const [before, current, action] of [
      ["- [ ] see [the\n  link](https://x.y) now\n", "see [the", "set"],
      ["- [ ] Open `multiline\n  code span`\n", "Open `multiline", "set"],
      ["- [ ] Copied <!-- pa id=copy1111 -->\n", "Copied", "delete"],
      ["- [ ] Kept <!-- pa id=kept1111 -->\n", "Kept", "set"],
    ] as const) {
      const dir = tempDir("pa-edit-shapes-");
      const path = join(dir, "todos.md");
      writeFileSync(path, before);
      const revision = todosRevision(path, before);
      const ids: string[] = [];
      const adopt = {
        projectRoot: dir, projectId: "test", allowedRoots: [dir], relPath: "todos.md",
        isIndexedOwner: (id: string) => id === "copy1111" ? "other_file" as const : "owner" as const,
      };
      const expected = action === "delete" ? "" : before.replace("[ ]", "[x]");
      if (board) {
        const edit = action === "delete" ? { type: action, line: 1, current } : { type: action, line: 1, current, done: true };
        expect(writeTodoEdit(path, path, revision, edit, () => {}, {
          adopt, onApplied: info => ids.push(info.itemId),
        }), before).toBe("ok");
      } else {
        expect(writeTodosFile(path, path, revision, expected, () => {}, {
          adopt, onApplied: infos => ids.push(...infos.map(info => info.itemId)),
        }).ok).toBe(true);
      }
      expect(readFileSync(path, "utf8")).toBe(expected);
      if (action === "delete") expect(ids[0]).toStartWith("deleted-");
      else expect(ids).toEqual(current === "Kept" ? ["kept1111"] : []);
    }
  }
});

test("user-made ###/#### headings survive a sheet save, the list read, a status edit and a new to-do for their section", () => {
  const dir = tempDir("pa-todo-headings-");
  const path = join(dir, "todos.md");
  writeFileSync(path, "# Todos\n\n## Server\n\n- [ ] Rotate keys <!-- pa id=keys1111 -->\n- [ ] Patch kernel\n");
  const sheet = [
    "# Todos", "", "## Server", "", "- [ ] Rotate keys <!-- pa id=keys1111 -->", "",
    "### Backups", "", "- [ ] Patch kernel", "- [ ] Test restore", "",
    "#### Offsite", "", "- [/] Rent storage", "", "## Home", "", "- [ ] Fix sink", "",
  ].join("\n");
  const headings = (text: string) => text.split("\n").filter((line) => /^#{1,6} /.test(line));
  const unstamped = (text: string) => text.replace(/ <!-- pa id=[a-f0-9]{8} -->/g, "");
  expect(writeTodosFile(path, path, todosRevision(path, readFileSync(path, "utf8")), sheet, () => {}).ok).toBe(true);
  const saved = readFileSync(path, "utf8");
  expect(unstamped(saved)).toBe(sheet);
  expect(parseTodos(saved, () => null).map(({ text, heading }) => [text, heading])).toEqual([
    ["Rotate keys", "Server"], ["Patch kernel", "Backups"], ["Test restore", "Backups"], ["Rent storage", "Offsite"], ["Fix sink", "Home"],
  ]);

  const restore = parseTodos(saved, () => null).find((item) => item.text === "Test restore")!;
  expect(writeTodoEdit(path, path, todosRevision(path, saved), { type: "set", line: restore.line, current: "Test restore", done: true }, () => {})).toBe("ok");
  const edited = readFileSync(path, "utf8");
  expect(headings(edited)).toEqual(headings(sheet));
  expect(unstamped(edited)).toBe(sheet.replace("- [ ] Test restore", "- [x] Test restore"));

  const added = applyItemsToTodoFile(edited, [{ id: "new11111", kind: "todo.add", file: "todos.md", text: "Check backup logs", heading: "Backups" }]);
  expect(unstamped(added.content)).toBe(unstamped(edited).replace("- [x] Test restore\n", "- [x] Test restore\n- [ ] Check backup logs <!-- pa id=new11111 -->\n"));
  expect(parseTodos(added.content, () => null).find((item) => item.text === "Check backup logs")?.heading).toBe("Backups");
});
