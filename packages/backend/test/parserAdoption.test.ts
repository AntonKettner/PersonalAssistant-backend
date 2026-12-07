import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, ProjectRouteSchema, type MeetingClassification, type SynthesisOutput } from "@pa/shared";
import { applyWishEdit, WishEditError } from "../src/automations/wishesEdit";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { PA_DIR } from "../src/core/fileMap";
import { formatPaMarker, matchesTodoOwnershipHash, parseTrailingMarker, stripPaMarkerFromLine, todoOwnershipHash } from "../src/core/markers";
import { type Complete } from "../src/core/providers";
import { type OpenWhisprNote } from "../src/ingest/openwhispr/db";
import { applySynthesis, removeMeetingFiles, synthesizeMeeting } from "../src/ingest/openwhispr/executor";
import { adoptTodoFile, adoptTodosText } from "../src/todos/adopt";
import { parseTodoLines } from "../src/todos/parser";
import { listTodos, parseTodos, readTodos, todosRevision } from "../src/todos/todos";
import { applyTodoEdit, createTodoSessions, writeTodoEdit } from "../src/todos/todosEdit";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const runGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const sampleNote = (id: number, title: string): OpenWhisprNote => ({
  id,
  space_id: 1,
  account_id: "a1",
  folder_id: 1,
  folder_name: "Meetings",
  title,
  content: "",
  transcript: JSON.stringify([{ text: "Let us follow up on the release checklist.", source: "mic", timestamp: 1_700_000_000_000 }]),
  created_at: "2026-12-07 10:00:00",
  speakers: new Map(),
  session: { finalized: true, publishedRev: 1 },
});

const classification: MeetingClassification = {
  project_id: "alpha",
  slug: "alpha",
  confidence: 0.95,
  reason: "Matched alpha",
  candidate_project_ids: ["alpha"],
  suggested_new_folder_slug: "alpha",
  one_line_summary: "Weekly sync",
  participants: [],
};

const fakeComplete = (output: SynthesisOutput): Complete => async (_task, _prompt, schema) => ({
  data: schema.parse(output),
  providerId: "anthropic",
  model: "test",
});

describe("C2: shared parser, marker grammar, and silent adoption", () => {
  test("marker grammar parses new and legacy forms, strips cleanly, and matches old and new ownership hashes", () => {
    const newWithNote = parseTrailingMarker("Deploy release <!-- pa id=abcd1234 n=52 -->");
    expect(newWithNote.text).toBe("Deploy release");
    expect(newWithNote.marker).toEqual({ id: "abcd1234", noteId: 52, legacy: false, raw: "<!-- pa id=abcd1234 n=52 -->" });

    const newOnlyId = parseTrailingMarker("Human task <!-- pa id=deadbeef -->  ");
    expect(newOnlyId.text).toBe("Human task");
    expect(newOnlyId.marker).toEqual({ id: "deadbeef", noteId: null, legacy: false, raw: "<!-- pa id=deadbeef -->" });

    const legacy = parseTrailingMarker("Legacy task <!-- pa:n7 -->");
    expect(legacy.text).toBe("Legacy task");
    expect(legacy.marker).toEqual({ id: null, noteId: 7, legacy: true, raw: "<!-- pa:n7 -->" });

    const legacyLine = "- [ ] Legacy task <!-- pa:n7 -->\n";
    const adoptedLine = `- [ ] Legacy task ${formatPaMarker("abcd1234", 7)}\n`;
    expect(stripPaMarkerFromLine(legacyLine)).toBe("- [ ] Legacy task\n");
    expect(stripPaMarkerFromLine(adoptedLine)).toBe("- [ ] Legacy task\n");
    expect(todoOwnershipHash(legacyLine)).toBe(todoOwnershipHash(adoptedLine));

    const legacyWholeLineHash = Bun.CryptoHasher.hash("sha256", legacyLine, "hex");
    expect(matchesTodoOwnershipHash(legacyLine, 7, [legacyWholeLineHash])).toBe(true);
    expect(matchesTodoOwnershipHash(adoptedLine, 7, [legacyWholeLineHash])).toBe(true);
    expect(matchesTodoOwnershipHash(`- [ ] Edited task ${formatPaMarker("abcd1234", 7)}\n`, 7, [legacyWholeLineHash])).toBe(false);
  });

  test("Proof 1: round-trip on a 66 top-level + 37 nested tasks file keeps untouched bytes identical and parsed meaning unchanged", () => {
    const lines: string[] = [
      "# Project Todos",
      "",
      "Context paragraph with `inline` code and [a link](https://example.test).",
      "",
      "```md",
      "- [ ] Fenced top-level task must be ignored",
      "  - [ ] Fenced nested task must be ignored",
      "```",
      "",
      "- Non-task bullet",
      "- [ ]   ",
      "",
    ];
    let topCount = 0;
    let nestedCount = 0;
    for (let i = 1; i <= 66; i++) {
      topCount++;
      const bullet = i % 15 === 0 ? "*" : "-";
      const box = i % 4 === 0 ? "x" : i % 11 === 0 ? "X" : " ";
      const suffix = i === 5
        ? " <!-- pa:n52 -->"
        : i === 10
          ? " <!-- pa id=keep0001 -->"
          : i === 11
            ? " <!-- pa id=dup00001 -->"
            : i === 12
              ? " <!-- pa id=dup00001 n=9 -->"
              : "";
      lines.push(`${bullet} [${box}] Top-level task ${i}${suffix}`);
      if (nestedCount < 37) {
        nestedCount++;
        const indent = i % 3 === 0 ? "\t" : i % 2 === 0 ? "    " : "  ";
        const subBox = nestedCount % 3 === 0 ? "x" : " ";
        lines.push(`${indent}- [${subBox}] Nested task ${nestedCount} under ${i}`);
      }
    }
    expect([topCount, nestedCount]).toEqual([66, 37]);
    const original = `${lines.join("\n")}\n`;

    const before = parseTodoLines(original);
    expect(before.tasks).toHaveLength(103);
    expect(before.tasks.filter((t) => t.indent === "")).toHaveLength(66);
    expect(before.tasks.filter((t) => t.indent !== "")).toHaveLength(37);

    const adopted = adoptTodosText(original);
    expect(adopted.changed).toBe(true);
    expect(adopted.stamped).toBe(99);
    expect(adopted.upgraded).toBe(1);
    expect(adopted.deduplicated).toBe(1);

    const after = parseTodoLines(adopted.content);
    expect(after.tasks).toHaveLength(103);

    // Every parsed task preserves its exact line, indent, bullet, box, done, text, and noteId.
    const meaning = (parsed: ReturnType<typeof parseTodoLines>) =>
      parsed.tasks.map(({ line, indent, bullet, box, done, text, marker }) => ({
        line, indent, bullet, box, done, text, noteId: marker?.noteId ?? null,
      }));
    expect(meaning(after)).toEqual(meaning(before));

    // All 103 tasks now have unique non-null IDs; the already-unique ID survived untouched.
    const ids = after.tasks.map((t) => t.marker?.id);
    expect(ids.every((id) => typeof id === "string" && id.length >= 8)).toBe(true);
    expect(new Set(ids).size).toBe(103);
    expect(after.tasks.find((t) => t.text === "Top-level task 10")?.marker?.id).toBe("keep0001");
    expect(after.tasks.find((t) => t.text === "Top-level task 11")?.marker?.id).toBe("dup00001");
    expect(after.tasks.find((t) => t.text === "Top-level task 12")?.marker?.id).not.toBe("dup00001");
    expect(after.tasks.find((t) => t.text === "Top-level task 12")?.marker?.noteId).toBe(9);
    expect(after.tasks.find((t) => t.text === "Top-level task 5")?.marker?.noteId).toBe(52);

    // Untouched lines (prose, fences, empty checkboxes, already-marked line) are byte-for-byte identical.
    const beforeRaw = original.split(/(?<=\n)/);
    const afterRaw = adopted.content.split(/(?<=\n)/);
    expect(afterRaw.length).toBe(beforeRaw.length);
    const taskIndexes = new Set(before.tasks.map((t) => t.index));
    const untouchedTaskIndex = before.tasks.find((t) => t.text === "Top-level task 10")!.index;
    for (let i = 0; i < beforeRaw.length; i++) {
      if (!taskIndexes.has(i) || i === untouchedTaskIndex) {
        expect(afterRaw[i]).toBe(beforeRaw[i]);
      }
    }

    // Second adoption is a complete no-op.
    const second = adoptTodosText(adopted.content);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(adopted.content);
  });

  test("Proof 2: meeting resync after adoption changes no ids, adds nothing, and preserves the permanent pre-adoption snapshot", async () => {
    const root = tempDir("pa-c2-resync-");
    const projectRoot = join(root, "alpha");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    mkdirSync(join(projectRoot, ".meetings", "raw"), { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, ".todos", "README.md");
    const originalTodos = [
      "# Alpha Todos",
      "",
      "- [ ] Existing human task",
      "  - [ ] Nested human subtask",
      "- [ ] Existing meeting task <!-- pa:n1 -->",
      "",
    ].join("\n");
    writeFileSync(todosPath, originalTodos);

    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const route = ProjectRouteSchema.parse({
      id: "alpha",
      root_path: projectRoot,
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });
    const output: SynthesisOutput = {
      summary_md: "## Summary\n\nSynced.",
      todo_adds: ["Existing meeting task", "New follow-up"],
      todo_completes: ["Nested human subtask"],
      timeline_entries: [{ date: "2026-12-07", event: "Weekly sync" }],
    };

    // Views never adopt or touch disk.
    const viewed = listTodos([{ projectId: "alpha", name: "Alpha", root: projectRoot, todosPath: ".todos/README.md" }], {
      target: () => ({ path: todosPath, redirected: false }),
      read: readTodos,
      meeting: () => null,
    });
    expect(viewed[0]?.items).toHaveLength(3);
    expect(readFileSync(todosPath, "utf8")).toBe(originalTodos);
    expect(existsSync(join(projectRoot, PA_DIR))).toBe(false);

    // First synthesis adopts, writes permanent pre-adoption snapshot, completes nested task, and adds new meeting task.
    const first = await synthesizeMeeting({
      note: sampleNote(1, "Weekly"),
      route,
      classification,
      config,
      complete: fakeComplete(output),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(first).not.toBeNull();
    const afterFirst = readFileSync(todosPath, "utf8");
    const parsedFirst = parseTodoLines(afterFirst);
    expect(parsedFirst.tasks).toHaveLength(4);
    expect(parsedFirst.tasks.every((t) => t.marker?.id !== null)).toBe(true);
    expect(parsedFirst.tasks.find((t) => t.text === "Nested human subtask")?.done).toBe(true);
    expect(parsedFirst.tasks.find((t) => t.text === "Nested human subtask")?.indent).toBe("  ");
    expect(parsedFirst.tasks.find((t) => t.text === "New follow-up")?.marker?.noteId).toBe(1);

    // Pre-adoption snapshot holds the exact original bytes before adoption.
    const key = Bun.CryptoHasher.hash("sha256", ".todos/README.md", "hex").slice(0, 12);
    const snapshotPath = join(projectRoot, PA_DIR, "history", "pre-adoption", `${key}-README.md`);
    expect(existsSync(snapshotPath)).toBe(true);
    expect(readFileSync(snapshotPath, "utf8")).toBe(originalTodos);

    // Second synthesis (resync) changes NO ids, adds NOTHING, and keeps the file byte-identical.
    const second = await synthesizeMeeting({
      note: sampleNote(1, "Weekly"),
      route,
      classification,
      config,
      complete: fakeComplete(output),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      ownership: first!.ownership,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(second).not.toBeNull();
    expect(readFileSync(todosPath, "utf8")).toBe(afterFirst);

    // Appending a new unmarked task later and adopting again NEVER overwrites the permanent pre-adoption snapshot.
    writeFileSync(todosPath, `${afterFirst}- [ ] Added later\n`);
    const reAdopted = adoptTodoFile({
      projectRoot,
      projectId: "alpha",
      allowedRoots: [root],
      relPath: ".todos/README.md",
      absPath: todosPath,
      policy: "referenced",
      homeDir: root,
    });
    expect(reAdopted.status).toBe("adopted");
    if (reAdopted.status === "adopted") expect(reAdopted.snapshotCreated).toBe(false);
    expect(readFileSync(snapshotPath, "utf8")).toBe(originalTodos);
  });

  test("Proof 3: an old meeting's reroute still removes its lines before and after adoption, while preserving human edits", () => {
    const root = tempDir("pa-c2-reroute-");
    const projectRoot = join(root, "old-proj");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    mkdirSync(join(projectRoot, ".meetings", "raw"), { recursive: true });
    const todosPath = join(projectRoot, ".todos", "README.md");
    const legacyLine1 = "- [ ] Old meeting task 1 <!-- pa:n42 -->\n";
    const legacyLine2 = "- [ ] Old meeting task 2 <!-- pa:n42 -->\n";
    const humanLine = "- [ ] Keep human task\n";
    writeFileSync(todosPath, `${humanLine}${legacyLine1}${legacyLine2}`);

    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const route = ProjectRouteSchema.parse({
      id: "old-proj",
      root_path: projectRoot,
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });

    // Legacy ownership stored whole-line hashes including `<!-- pa:n42 -->`.
    const legacyOwnership = {
      raw: "unused",
      note: "unused",
      todos: [
        Bun.CryptoHasher.hash("sha256", legacyLine1, "hex"),
        Bun.CryptoHasher.hash("sha256", legacyLine2, "hex"),
      ],
      timeline: null,
    };

    // Adopt the file (upgrades `<!-- pa:n42 -->` to `<!-- pa id=<id> n=42 -->`).
    const adopted = adoptTodoFile({
      projectRoot,
      projectId: "old-proj",
      allowedRoots: [root],
      relPath: ".todos/README.md",
      absPath: todosPath,
      policy: "referenced",
      homeDir: root,
    });
    expect(adopted.status).toBe("adopted");

    // Human edits task 2's text after adoption (keeping its marker).
    const afterAdopt = readFileSync(todosPath, "utf8");
    const edited = afterAdopt.replace("Old meeting task 2", "Human-edited task 2");
    writeFileSync(todosPath, edited);

    // Reroute cleanup with the OLD pre-C2 ownership removes task 1 and preserves task 2 + humanLine.
    removeMeetingFiles({
      noteId: 42,
      route,
      root: projectRoot,
      config,
      ownership: legacyOwnership,
      homeDir: root,
      keepPaths: [],
    });

    const remaining = parseTodos(readFileSync(todosPath, "utf8"), () => null);
    expect(remaining.map((item) => item.text)).toEqual(["Keep human task", "Human-edited task 2"]);
  });

  test("silent adoption skips when an editor session is open and rejects symlinked pre-adoption dirs", () => {
    const root = tempDir("pa-c2-session-");
    const projectRoot = join(root, "alpha");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    const todosPath = join(projectRoot, ".todos", "README.md");
    const initial = "- [ ] Open task\n";
    writeFileSync(todosPath, initial);

    const sessions = createTodoSessions();
    expect(sessions.hasActive()).toBe(false);
    expect(sessions.begin("sess-1234")).toBe("ok");
    expect(sessions.hasActive()).toBe(true);

    const skipped = adoptTodoFile({
      projectRoot,
      projectId: "alpha",
      allowedRoots: [root],
      relPath: ".todos/README.md",
      absPath: todosPath,
      policy: "referenced",
      homeDir: root,
      hasOpenEditSession: () => sessions.hasActive(),
    });
    expect(skipped).toEqual({ status: "skipped", reason: "open_edit_session" });
    expect(readFileSync(todosPath, "utf8")).toBe(initial);

    sessions.end("sess-1234");
    expect(sessions.hasActive()).toBe(false);

    // Symlinked .personal-assistant/history/pre-adoption is rejected.
    const outside = tempDir("pa-c2-outside-");
    mkdirSync(join(projectRoot, PA_DIR, "history"), { recursive: true });
    symlinkSync(outside, join(projectRoot, PA_DIR, "history", "pre-adoption"));
    expect(() => adoptTodoFile({
      projectRoot,
      projectId: "alpha",
      allowedRoots: [root],
      relPath: ".todos/README.md",
      absPath: todosPath,
      policy: "referenced",
      homeDir: root,
    })).toThrow();
    expect(readFileSync(todosPath, "utf8")).toBe(initial);
  });

  test("markers never change wish status reading, never show in views, and survive every edit", () => {
    const md = [
      "## Feature",
      "",
      "- ✅ Shipped and reopened 🔁 <!-- pa id=w1234567 -->",
      "- ⬜ Plain wish <!-- pa id=w2345678 n=12 -->",
      "- 🟡 Partly done <!-- pa:n9 -->",
      "",
    ].join("\n");
    const model = parseWishes(md);
    expect(model.sections[0]?.wishes).toMatchObject([
      { id: "w1234567", status: "reopened", textMd: "Shipped and reopened 🔁" },
      { id: "w2345678", status: "open", textMd: "Plain wish" },
      { status: "partly", textMd: "Partly done" },
    ]);

    const markedDone = applyWishEdit(md, { type: "set", line: 3, textMd: "Shipped and reopened 🔁", status: "done" });
    expect(markedDone.split("\n")[2]).toBe("- ✅ Shipped and reopened <!-- pa id=w1234567 -->");

    const renamed = applyWishEdit(md, { type: "set", line: 4, textMd: "Plain wish", text: "Renamed wish" });
    expect(renamed.split("\n")[3]).toBe("- ⬜ Renamed wish <!-- pa id=w2345678 n=12 -->");

    expect(() => applyWishEdit(md, { type: "set", line: 4, textMd: "Plain wish", text: "Bad <!-- pa id=fake -->" })).toThrow(WishEditError);

    // Nested todo edit preserves indent, bullet, and new PA marker.
    const nested = "- [ ] Parent <!-- pa id=p1111111 -->\n  * [ ] Child <!-- pa id=c2222222 n=5 -->\n";
    const tickedChild = applyTodoEdit(nested, { type: "set", line: 2, current: "Child", done: true });
    expect(tickedChild).toBe("- [ ] Parent <!-- pa id=p1111111 -->\n  * [x] Child <!-- pa id=c2222222 n=5 -->\n");
    const renamedChild = applyTodoEdit(tickedChild, { type: "set", line: 2, current: "Child", text: "Child v2" });
    expect(renamedChild).toBe("- [ ] Parent <!-- pa id=p1111111 -->\n  * [x] Child v2 <!-- pa id=c2222222 n=5 -->\n");

    // Executor completes nested tasks while keeping indent, bullet, and marker.
    const synth = applySynthesis(nested, "", 5, {
      summary_md: "Done",
      todo_adds: ["Child"],
      todo_completes: ["Child"],
      timeline_entries: [],
    });
    expect(synth.todos).toContain("  * [x] Child <!-- pa id=c2222222 n=5 -->");
  });

  test("R1 regressions: nested list fences, BOM line 1, hard breaks, legacy spacing, copied-row replay, CRLF wishes, and wish ID collisions", () => {
    // 1. Nested 4-space fences under list items are code blocks, never parsed or stamped.
    const nestedFence = [
      "- [ ] Real parent",
      "    ```md",
      "    - [ ] Example inside 4-space list fence",
      "    ```",
      "  - [ ] Real child",
      "",
    ].join("\n");
    const parsedNested = parseTodoLines(nestedFence);
    expect(parsedNested.tasks.map((t) => t.text)).toEqual(["Real parent", "Real child"]);
    const adoptedNested = adoptTodosText(nestedFence);
    expect(adoptedNested.content).toContain("    - [ ] Example inside 4-space list fence\n");

    // 2. Leading UTF-8 BOM on line 1 still parses, adopts, edits, and completes while preserving BOM.
    const bomFile = "\uFEFF- [ ] First BOM task\n- [ ] Second\n";
    expect(parseTodoLines(bomFile).tasks.map((t) => t.text)).toEqual(["First BOM task", "Second"]);
    const adoptedBom = adoptTodosText(bomFile);
    expect(adoptedBom.content.startsWith("\uFEFF- [ ] First BOM task <!-- pa id=")).toBe(true);
    const tickedBom = applyTodoEdit(adoptedBom.content, { type: "set", line: 1, current: "First BOM task", done: true });
    expect(tickedBom.startsWith("\uFEFF- [x] First BOM task <!-- pa id=")).toBe(true);

    // 3. Markdown hard breaks (2 trailing spaces) survive adoption.
    const hardBreak = "- [ ] Line one  \n  Line two\n";
    const adoptedBreak = adoptTodosText(hardBreak);
    expect(adoptedBreak.content).toMatch(/^- \[ \] Line one <!-- pa id=[0-9a-f]{8} -->  \n  Line two\n$/);

    // 4. Legacy extra spacing around marker preserves exact whole-line ownership hash across adoption.
    const spacedLegacy = "- [ ] Spaced task  <!-- pa:n7 -->  \n";
    const spacedHash = Bun.CryptoHasher.hash("sha256", spacedLegacy, "hex");
    const adoptedSpaced = adoptTodosText(spacedLegacy);
    expect(matchesTodoOwnershipHash(adoptedSpaced.content, 7, [spacedHash])).toBe(true);

    // 5. Forced replay never deletes a user-copied row with a distinct ID and keeps trailing spaces.
    const copied = "- [ ] Follow up <!-- pa id=aaaa1111 n=1 -->  \n- [ ] Follow up <!-- pa id=bbbb2222 n=1 -->\n";
    const replayed = applySynthesis(copied, "", 1, {
      summary_md: "Replay",
      todo_adds: ["Follow up"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(replayed.todos).toBe(copied);

    // 6. CRLF wishes strip markers on multi-line paragraphs and preserve CRLF on edits.
    const crlfWishes = "## Feature\r\n\r\n- ⬜ First line <!-- pa id=w1111111 -->\r\n  Second line\r\n- ✅ Done item 🔁 <!-- pa id=w2222222 -->\r\n";
    const parsedCrlf = parseWishes(crlfWishes);
    expect(parsedCrlf.sections[0]?.wishes).toMatchObject([
      { id: "w1111111", textMd: "First line\nSecond line" },
      { id: "w2222222", status: "reopened", textMd: "Done item 🔁" },
    ]);
    const editedCrlf = applyWishEdit(crlfWishes, { type: "set", line: 5, textMd: "Done item 🔁", status: "done" });
    expect(editedCrlf).toContain("- ✅ Done item <!-- pa id=w2222222 -->\r\n");

    // 7. Wish marker ID `wish-2` never collides with an unmarked wish on line 2.
    const collidingWishes = "- ⬜ Marked <!-- pa id=wish-2 -->\n- ⬜ Unmarked\n";
    const ids = parseWishes(collidingWishes).sections[0]!.wishes.map((w) => w.id);
    expect(new Set(ids).size).toBe(2);
  });

  test("R1 regressions: oversized and invalid-UTF8 todos skip cleanly in synthesis, and pre-read confinement rejects parent symlink", async () => {
    const root = tempDir("pa-c2-r1-safety-");
    const projectRoot = join(root, "alpha");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    mkdirSync(join(projectRoot, ".meetings", "raw"), { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, ".todos", "README.md");
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const route = ProjectRouteSchema.parse({
      id: "alpha",
      root_path: projectRoot,
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });

    // Invalid UTF-8 todos file is skipped rather than overwritten with replacement chars.
    const invalidBytes = Buffer.concat([Buffer.from("- [ ] Keep\n"), Buffer.from([0xe9]), Buffer.from("\n")]);
    writeFileSync(todosPath, invalidBytes);
    const invalidResult = await synthesizeMeeting({
      note: sampleNote(10, "Invalid UTF-8"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["New"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(invalidResult).not.toBeNull();
    expect(readFileSync(todosPath).equals(invalidBytes)).toBe(true);

    // Oversized todos file (> 1 MiB) skips todos instead of aborting synthesis.
    const huge = `- [ ] ${"x".repeat(1024 * 1024 + 32)}\n`;
    writeFileSync(todosPath, huge);
    const hugeResult = await synthesizeMeeting({
      note: sampleNote(11, "Huge todos"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["New"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(hugeResult).not.toBeNull();
    expect(readFileSync(todosPath, "utf8")).toBe(huge);

    // Parent symlink on relPath is rejected BEFORE reading or creating a pre-adoption snapshot.
    const outside = tempDir("pa-c2-outside-parent-");
    writeFileSync(join(outside, "README.md"), "- [ ] Outside secret\n");
    const linkedProj = join(root, "linked");
    mkdirSync(linkedProj, { recursive: true });
    symlinkSync(outside, join(linkedProj, ".todos"));
    expect(() => adoptTodoFile({
      projectRoot: linkedProj,
      projectId: "linked",
      allowedRoots: [root],
      relPath: ".todos/README.md",
      absPath: join(linkedProj, ".todos", "README.md"),
      policy: "referenced",
      homeDir: root,
    })).toThrow();
    expect(existsSync(join(linkedProj, PA_DIR))).toBe(false);

    // Sibling mapped to-do lists in effectiveMap.todos are also silently adopted during synthesis.
    const multiRoot = join(root, "multi");
    mkdirSync(join(multiRoot, "local", ".todos"), { recursive: true });
    mkdirSync(join(multiRoot, ".meetings", "raw"), { recursive: true });
    runGit(multiRoot, "init", "-q");
    const readmeTodos = join(multiRoot, "local", ".todos", "README.md");
    const siblingTodos = join(multiRoot, "local", ".todos", "tasks.md");
    writeFileSync(readmeTodos, "# Index\n");
    writeFileSync(siblingTodos, "- [ ] Sibling task\n  - [ ] Nested sibling\n");
    const multiRoute = ProjectRouteSchema.parse({
      id: "multi",
      root_path: multiRoot,
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: "local/.todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });
    const effectiveMap = {
      projectId: "multi",
      root: multiRoot,
      revision: "rev-1",
      meetings: { kind: "meetings" as const, path: ".meetings", absPath: join(multiRoot, ".meetings"), valid: true, readOnly: false, reason: null },
      raw_transcripts: { kind: "raw_transcripts" as const, path: ".meetings/raw", absPath: join(multiRoot, ".meetings", "raw"), valid: true, readOnly: false, reason: null },
      todo_target: { kind: "todo_target" as const, path: "local/.todos/README.md", absPath: readmeTodos, valid: true, readOnly: false, reason: null },
      timeline: { kind: "timeline" as const, path: ".meetings/timeline.md", absPath: join(multiRoot, ".meetings", "timeline.md"), valid: true, readOnly: false, reason: null },
      wishes: { kind: "wishes" as const, path: ".personal-assistant/wishes.md", absPath: join(multiRoot, ".personal-assistant", "wishes.md"), valid: true, readOnly: false, reason: null },
      inbox: { kind: "inbox" as const, path: ".personal-assistant/inbox", absPath: join(multiRoot, ".personal-assistant", "inbox"), valid: true, readOnly: false, reason: null },
      todos: [
        { kind: "todos" as const, path: "local/.todos/README.md", absPath: readmeTodos, valid: true, readOnly: false, reason: null },
        { kind: "todos" as const, path: "local/.todos/tasks.md", absPath: siblingTodos, valid: true, readOnly: false, reason: null },
      ],
      invalid: [],
      configError: null,
    };
    const multiRes = await synthesizeMeeting({
      note: sampleNote(12, "Multi list"),
      route: multiRoute,
      classification: { ...classification, project_id: "multi", slug: "multi" },
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: [], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      effectiveMap,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(multiRes).not.toBeNull();
    const adoptedSibling = parseTodoLines(readFileSync(siblingTodos, "utf8")).tasks;
    expect(adoptedSibling).toHaveLength(2);
    expect(adoptedSibling.every((t) => t.marker?.id !== null)).toBe(true);
  }, 15_000);

  test("R2 regressions: CommonMark comments/fences, BOM reorder, 1:1 resync ownership, backslash hard break, middle wish markers, open-lease UTF-8 guard", async () => {
    // 1. Multiline HTML comment, empty bullet + 4-space fence, and same-line bullet fence never parse or stamp.
    const trickyMd = [
      "<!--",
      "- [ ] Hidden in HTML comment",
      "-->",
      "-    ",
      "    ```",
      "    - [ ] Fake in empty-bullet fence",
      "    ```",
      "- ```md",
      "  - [ ] Fake in same-line bullet fence",
      "  ```",
      "- [ ] Genuine task",
      "",
    ].join("\n");
    expect(parseTodoLines(trickyMd).tasks.map((t) => t.text)).toEqual(["Genuine task"]);
    const adoptedTricky = adoptTodosText(trickyMd);
    expect(adoptedTricky.stamped).toBe(1);
    expect(adoptedTricky.content).toContain("- [ ] Hidden in HTML comment\n");
    expect(adoptedTricky.content).toContain("    - [ ] Fake in empty-bullet fence\n");
    expect(adoptedTricky.content).toContain("  - [ ] Fake in same-line bullet fence\n");

    // 2. Reordered meeting replay with line-0 BOM keeps BOM at byte 0 and keeps both tasks in place.
    const bomMeeting = "\uFEFF- [ ] Send deck <!-- pa id=aaaa1111 n=1 -->\n- [ ] Book venue <!-- pa id=bbbb2222 n=1 -->\n";
    const reordered = applySynthesis(bomMeeting, "", 1, {
      summary_md: "Reordered",
      todo_adds: ["Book venue", "Send deck"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(reordered.todos).toBe(bomMeeting);
    expect(parseTodoLines(reordered.todos).tasks.map((t) => t.text)).toEqual(["Send deck", "Book venue"]);

    // 3. Backslash hard break survives adoption with stable task text.
    const backslashBreak = "- [ ] Review\\\n  continuation\n";
    const adoptedBackslash = adoptTodosText(backslashBreak);
    expect(adoptedBackslash.content).toMatch(/^- \[ \] Review <!-- pa id=[0-9a-f]{8} -->\\\n  continuation\n$/);
    expect(parseTodoLines(adoptedBackslash.content).tasks[0]?.text).toBe("Review\\");
    expect(adoptTodosText(adoptedBackslash.content).changed).toBe(false);

    // 4. Middle continuation line wish marker is stripped, and status-only toggle keeps trailing hard-break spaces.
    const multiWish = "## W\n\n- ⬜ Line 1\n  Line 2 <!-- pa id=w3333333 -->\n  Line 3\n- ⬜ Break <!-- pa id=w4444444 -->  \n  Next\n";
    const parsedMulti = parseWishes(multiWish);
    expect(parsedMulti.sections[0]?.wishes[0]).toMatchObject({ id: "w3333333", textMd: "Line 1\nLine 2\nLine 3" });
    const toggledBreak = applyWishEdit(multiWish, { type: "set", line: 6, textMd: "Break  \nNext", status: "done" });
    expect(toggledBreak).toContain("- ✅ Break <!-- pa id=w4444444 -->  \n");

    // 5. Open editor lease still enforces strict UTF-8 check in synthesizeMeeting (never corrupts with U+FFFD).
    const root = tempDir("pa-c2-r2-");
    const projectRoot = join(root, "alpha");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    mkdirSync(join(projectRoot, ".meetings", "raw"), { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, ".todos", "README.md");
    const invalidBytes = Buffer.concat([Buffer.from("- [ ] Keep\n"), Buffer.from([0xe9]), Buffer.from("\n")]);
    writeFileSync(todosPath, invalidBytes);
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const route = ProjectRouteSchema.parse({
      id: "alpha",
      root_path: projectRoot,
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });
    const res = await synthesizeMeeting({
      note: sampleNote(20, "Open lease invalid UTF-8"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["New"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      hasOpenTodoSession: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(res).not.toBeNull();
    expect(readFileSync(todosPath).equals(invalidBytes)).toBe(true);

    // 6. Resync after user copies a meeting task identically is ambiguous (keeps ownership token and never deletes either copy).
    writeFileSync(todosPath, "");
    const filed = await synthesizeMeeting({
      note: sampleNote(21, "Copy test"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["Follow up"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    const line1 = readFileSync(todosPath, "utf8");
    writeFileSync(todosPath, `${line1}${line1}`);
    const resynced = await synthesizeMeeting({
      note: sampleNote(21, "Copy test"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["Follow up"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      ownership: filed!.ownership,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(resynced!.ownership.todos).toHaveLength(0);
    removeMeetingFiles({
      noteId: 21,
      route,
      root: projectRoot,
      config,
      ownership: resynced!.ownership,
      homeDir: root,
      keepPaths: [],
    });
    expect(parseTodos(readFileSync(todosPath, "utf8"), () => null).map((t) => t.text)).toEqual(["Follow up", "Follow up"]);
  }, 15_000);

  test("R3 regressions: AST fences, safe marker insertion, backslash rename, HTML block append, parent-child guard, ID-scoped reroute & skipped ownership", async () => {
    // 1. Multiline code span & multiline HTML comment on task line 1 are left unstamped.
    const unsafeMd = [
      "- [ ] Open `multiline",
      "  code span`",
      "- [ ] Open <!-- multiline",
      "  comment -->",
      "- [ ] Safe task",
      "",
    ].join("\n");
    const adoptedUnsafe = adoptTodosText(unsafeMd);
    expect(adoptedUnsafe.stamped).toBe(1);
    expect(adoptedUnsafe.content).toContain("- [ ] Open `multiline\n");
    expect(adoptedUnsafe.content).toContain("- [ ] Open <!-- multiline\n");

    // 2. AST fence checks: unclosed fence in blockquote & dedented list closing fence throw; fence inside HTML comment is valid.
    expect(() => parseTodoLines("> ```\n> - [ ] x\n")).toThrow();
    expect(() => parseTodoLines("- Notes:\n  ```md\n  hello\n```\n- [ ] Hidden\n")).toThrow();
    expect(parseTodoLines("<!--\n```md\n-->\n- [ ] Real task\n").tasks.map((t) => t.text)).toEqual(["Real task"]);

    // 3. Adopted backslash-hard-break task can be renamed cleanly with or without trailing backslash.
    const bsDir = tempDir("pa-c2-r3-bs-");
    const bsPath = join(bsDir, "README.md");
    const bsAdopted = adoptTodosText("- [ ] Review\\\n  continuation\n").content;
    writeFileSync(bsPath, bsAdopted);
    const { writeTodoEdit } = await import("../src/todos/todosEdit");
    const { todosRevision } = await import("../src/todos/todos");
    expect(writeTodoEdit(bsPath, bsPath, todosRevision(bsPath, bsAdopted), { type: "set", line: 1, current: "Review\\", text: "Ship release" }, () => {})).toBe("ok");
    const afterPlainRename = readFileSync(bsPath, "utf8");
    expect(parseTodoLines(afterPlainRename).tasks[0]?.text).toBe("Ship release");
    expect(writeTodoEdit(bsPath, bsPath, todosRevision(bsPath, afterPlainRename), { type: "set", line: 1, current: "Ship release", text: "Ship release\\" }, () => {})).toBe("ok");
    expect(parseTodoLines(readFileSync(bsPath, "utf8")).tasks[0]?.text).toBe("Ship release\\");

    // 4. Appending after <div>...</div> inserts a blank line so the new task parses visibly, and removing a PA parent never hides a 4-space human child.
    const afterDiv = applySynthesis("<div>\nexample\n</div>\n", "", 1, {
      summary_md: "Div",
      todo_adds: ["Visible after div"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(parseTodoLines(afterDiv.todos).tasks.map((t) => t.text)).toEqual(["Visible after div"]);

    const parentChild = "- [ ] Obsolete parent <!-- pa id=p1111111 n=1 -->\n    - [ ] Human child\n";
    const keptParent = applySynthesis(parentChild, "", 1, {
      summary_md: "Drop parent",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(parseTodoLines(keptParent.todos).tasks.map((t) => t.text)).toContain("Human child");

    // 5. Completed original + open user copy moved ABOVE original: replay keeps copy, ID-scoped reroute removes only original.
    const root = tempDir("pa-c2-r3-own-");
    const projectRoot = join(root, "alpha");
    mkdirSync(join(projectRoot, ".todos"), { recursive: true });
    mkdirSync(join(projectRoot, ".meetings", "raw"), { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, ".todos", "README.md");
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const route = ProjectRouteSchema.parse({
      id: "alpha",
      root_path: projectRoot,
      notes_dir: ".meetings",
      raw_transcripts_dir: ".meetings/raw",
      todos_path: ".todos/README.md",
      timeline_path: ".meetings/timeline.md",
    });
    writeFileSync(todosPath, "");
    const first = await synthesizeMeeting({
      note: sampleNote(30, "ID ownership"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["Original task"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    const origLine = readFileSync(todosPath, "utf8");
    // Place user's copy (different ID) ABOVE the original line.
    const copyAbove = `- [ ] Original task <!-- pa id=copy9999 n=30 -->\n${origLine}`;
    writeFileSync(todosPath, copyAbove);
    removeMeetingFiles({
      noteId: 30,
      route,
      root: projectRoot,
      config,
      ownership: first!.ownership,
      homeDir: root,
      keepPaths: [],
    });
    const remainingTasks = parseTodoLines(readFileSync(todosPath, "utf8")).tasks;
    expect(remainingTasks).toHaveLength(1);
    expect(remainingTasks[0]?.marker?.id).toBe("copy9999");

    // 6. Skipped resync (invalid UTF-8) carries forward prior ownership instead of wiping it, and removeMeetingFiles skips invalid UTF-8 without corrupting.
    const invalidBytes = Buffer.concat([Buffer.from(origLine), Buffer.from([0xe9]), Buffer.from("\n")]);
    writeFileSync(todosPath, invalidBytes);
    const skippedResync = await synthesizeMeeting({
      note: sampleNote(30, "ID ownership"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Summary", todo_adds: ["Original task"], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      stillCurrent: () => true,
      ownership: first!.ownership,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(skippedResync!.ownership.todos).toEqual(first!.ownership.todos);
    removeMeetingFiles({
      noteId: 30,
      route,
      root: projectRoot,
      config,
      ownership: first!.ownership,
      homeDir: root,
      keepPaths: [],
    });
    expect(readFileSync(todosPath).equals(invalidBytes)).toBe(true);
  }, 15_000);

  test("R4 regressions: renamed copy replay, multiline link & code-span markers, indented replacement, PA parent+child batch removal, wish trailing-backslash rename", () => {
    // 1. Renamed user copy of a meeting task survives unchanged replay when ownershipTodos is passed.
    const orig = "- [ ] Ship v1 <!-- pa id=orig1111 n=1 -->\n";
    const renamedCopy = "- [ ] Ship v2 <!-- pa id=copy2222 n=1 -->\n";
    const { todoOwnershipToken } = require("../src/core/markers") as typeof import("../src/core/markers");
    const replayRes = applySynthesis(`${orig}${renamedCopy}`, "", 1, {
      summary_md: "Replay",
      todo_adds: ["Ship v1"],
      todo_completes: [],
      timeline_entries: [],
    }, { ownershipTodos: [todoOwnershipToken(orig)] });
    expect(replayRes.todos).toBe(`${orig}${renamedCopy}`);

    // 2. Multiline link and Setext-heading multiline code span are left unstamped; space+backslash hard break preserves text & break; literal trailing backslash stays literal.
    const trickyAdopt = [
      "- [ ] Read [reference](",
      "  https://example.test)",
      "- [ ] Open `code",
      "  span`",
      "  ---",
      "- [ ] Review \\",
      "  continuation",
      "- [ ] Copy C:\\build\\",
      "",
    ].join("\n");
    const adopted = adoptTodosText(trickyAdopt);
    expect(adopted.content).toContain("- [ ] Read [reference](\n");
    expect(adopted.content).toContain("- [ ] Open `code\n");
    expect(adopted.content).toMatch(/- \[ \] Review <!-- pa id=[0-9a-f]{8} --> \\\n  continuation\n/);
    expect(parseTodoLines(adopted.content).tasks.find((t) => t.text.startsWith("Review"))?.text).toBe("Review \\");
    expect(adopted.content).toMatch(/- \[ \] Copy C:\\build\\ <!-- pa id=[0-9a-f]{8} -->\n/);

    // 3. Marker-shaped text inside a multiline code span is NOT treated as meeting ownership (todos) or stripped (wishes).
    const codeSpanMarker = "- [ ] Keep `example <!-- pa:n1 -->\n  end`\n";
    expect(parseTodoLines(codeSpanMarker).tasks[0]?.marker).toBeNull();
    const wishCodeSpan = "## W\n\n- ⬜ Keep `example <!-- pa id=abcd1234 -->\n  end`\n";
    expect(parseWishes(wishCodeSpan).sections[0]?.wishes[0]?.textMd).toContain("<!-- pa id=abcd1234 -->");

    // 4. Replacing a 4-space indented meeting parent with a human grandchild preserves Old meeting + grandchild (appending New meeting); childless indented slot still preserves indent.
    const nestedParent = "- [ ] Release prep\n    - [ ] Old meeting <!-- pa id=m1111111 n=1 -->\n        - [ ] Human grandchild\n";
    const replacedNested = applySynthesis(nestedParent, "", 1, {
      summary_md: "Replace",
      todo_adds: ["New meeting"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(parseTodoLines(replacedNested.todos).tasks.map((t) => t.text)).toEqual(["Release prep", "Old meeting", "Human grandchild", "New meeting"]);
    const childlessIndented = "- [ ] Release prep\n    - [ ] Old meeting <!-- pa id=m1111111 n=1 -->\n";
    const replacedChildless = applySynthesis(childlessIndented, "", 1, {
      summary_md: "Replace",
      todo_adds: ["New meeting"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(parseTodoLines(replacedChildless.todos).tasks.map((t) => `${t.indent}${t.text}`)).toEqual(["Release prep", "    New meeting"]);

    // 5. Removing both a PA parent and its 4-space PA child removes both cleanly without stranding the parent.
    const bothPa = "- [ ] Parent PA <!-- pa id=p1111111 n=1 -->\n    - [ ] Child PA <!-- pa id=c2222222 n=1 -->\n- [ ] Keep\n";
    const droppedBoth = applySynthesis(bothPa, "", 1, {
      summary_md: "Drop both",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(parseTodoLines(droppedBoth.todos).tasks.map((t) => t.text)).toEqual(["Keep"]);

    // 6. Single-line marked wish with trailing backslash can be renamed, and editing a meeting task to add `\` invalidates its ownership token.
    const wishBs = "## W\n\n- ⬜ Review <!-- pa id=w1234567 -->\\\n";
    const renamedWish = applyWishEdit(wishBs, { type: "set", line: 3, textMd: "Review\\", text: "Updated" });
    expect(renamedWish).toBe("## W\n\n- ⬜ Updated <!-- pa id=w1234567 -->\n");

    const tok = todoOwnershipToken(orig);
    expect(matchesTodoOwnershipHash(orig.replace("\n", "\\\n"), 1, [tok])).toBe(false);
  });

  test("R5 regressions: code/link-ending & 4-space/tab nested adoption, exact column marker auth, legacy hard-break invalidation, multiline add/rename, continuation-link guard", () => {
    // 1. Everyday tasks ending in inline code, links, autolinks, inline HTML, comments, emphasis+subtask, and code+hard-break ALL stamp.
    const everyday = [
      "- [ ] Run `bun test`",
      "- [ ] Read [the docs](https://example.com)",
      "- [ ] Check <https://example.com>",
      "- [ ] Press <kbd>Esc</kbd>",
      "- [ ] Fix <!-- note -->",
      "- [ ] Finish **release**",
      "  - [ ] Subtask",
      "- [ ] Run `bun test`  ",
      "  check",
      "- [ ] Run `bun test`\\",
      "  check",
      "    - [ ] Four-space nested `code` and [link](https://example.com)",
      "\t- [ ] Tab nested `code`",
      "",
    ].join("\n");
    const adoptedEveryday = adoptTodosText(everyday);
    const everydayTasks = parseTodoLines(adoptedEveryday.content).tasks;
    expect(everydayTasks).toHaveLength(11);
    expect(everydayTasks.every((t) => t.marker?.id !== null)).toBe(true);

    // 2. Real comment earlier on the line does NOT authenticate an identical literal inside a multiline code span at the end.
    const dupCommentTodo = "- [ ] Note <!-- pa:n1 --> and `literal <!-- pa:n1 -->\n  end`\n";
    expect(parseTodoLines(dupCommentTodo).tasks[0]?.marker).toBeNull();
    const dupCommentWish = "## W\n\n- ⬜ Note <!-- pa id=abcd1234 --> and `literal <!-- pa id=abcd1234 -->\n  end`\n";
    expect(parseWishes(dupCommentWish).sections[0]?.wishes[0]?.textMd).toContain("`literal <!-- pa id=abcd1234 -->");

    // 3. Pre-C2 legacy hash is invalidated when a user edits an adopted line to add `\`, ` \`, or `  `.
    const legacyRaw = "- [ ] Legacy item <!-- pa:n7 -->\n";
    const legacyHash = Bun.CryptoHasher.hash("sha256", legacyRaw, "hex");
    const adoptedLegacy = adoptTodosText(legacyRaw).content;
    expect(matchesTodoOwnershipHash(adoptedLegacy, 7, [legacyHash])).toBe(true);
    expect(matchesTodoOwnershipHash(adoptedLegacy.replace("\n", "\\\n"), 7, [legacyHash])).toBe(false);
    expect(matchesTodoOwnershipHash(adoptedLegacy.replace("\n", " \\\n"), 7, [legacyHash])).toBe(false);
    expect(matchesTodoOwnershipHash(adoptedLegacy.replace("\n", "  \n"), 7, [legacyHash])).toBe(false);

    // 4. applyTodoEdit(add) inserts after a multiline/sub-bulleted final task's endLine, never splitting its body.
    const multiLast = "- [ ] Last task\n  - non-task note\n";
    expect(applyTodoEdit(multiLast, { type: "add", text: "Brand new" })).toBe("- [ ] Last task\n  - non-task note\n- [ ] Brand new\n");

    // 5. applyTodoEdit(set text) preserves space+backslash hard break on multiline task and keeps literal backslash on single-line task.
    const spBs = "- [ ] Review <!-- pa id=abcd1234 --> \\\n  continuation\n";
    expect(applyTodoEdit(spBs, { type: "set", line: 1, current: "Review \\", text: "Updated \\" }))
      .toBe("- [ ] Updated <!-- pa id=abcd1234 --> \\\n  continuation\n");
    const singleBs = "- [ ] Copy C:\\build\\ <!-- pa id=abcd1234 -->\n";
    expect(applyTodoEdit(singleBs, { type: "set", line: 1, current: "Copy C:\\build\\", text: "Move D:\\dist\\" }))
      .toBe("- [ ] Move D:\\dist\\ <!-- pa id=abcd1234 -->\n");

    // 6. Removing a PA parent whose 4-space continuation link would become a code block preserves the parent.
    const contLink = "- [ ] Old parent <!-- pa id=p1111111 n=1 -->\n    [see docs](https://example.com)\n";
    const keptCont = applySynthesis(contLink, "", 1, {
      summary_md: "Drop",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(keptCont.todos).toBe(contLink);
  });

  test("R6 regressions: parent-endLine add, subtask literal backslash & 2-space rename, verified retirement with copy, retained ownership, duplicate-ID owner reservation, BOM wishes", () => {
    // 1. Adding after a nested last task with a trailing sibling note under the parent inserts AFTER the parent's note.
    const parentWithNote = "- [ ] Parent\n  - [ ] Child\n  - note for parent\n";
    expect(applyTodoEdit(parentWithNote, { type: "add", text: "Brand new" }))
      .toBe("- [ ] Parent\n  - [ ] Child\n  - note for parent\n- [ ] Brand new\n");

    // 2. Single-line parent with subtask keeps literal backslash on rename; 2-space hard-break task preserves 2 spaces on rename.
    const parentPath = "- [ ] Copy C:\\build\\ <!-- pa id=abcd1234 -->\n  - [ ] Subtask\n";
    expect(applyTodoEdit(parentPath, { type: "set", line: 1, current: "Copy C:\\build\\", text: "Move D:\\dist\\" }))
      .toBe("- [ ] Move D:\\dist\\ <!-- pa id=abcd1234 -->\n  - [ ] Subtask\n");
    const twoSpace = "- [ ] Run tests <!-- pa id=abcd1234 -->  \n  and check logs\n";
    expect(applyTodoEdit(twoSpace, { type: "set", line: 1, current: "Run tests", text: "Run all tests" }))
      .toBe("- [ ] Run all tests <!-- pa id=abcd1234 -->  \n  and check logs\n");

    // 3. Verified PA row is retired when dropped even if an unowned copy with the same text exists; retained rows keep ownership without prior tokens.
    const { todoOwnershipToken } = require("../src/core/markers") as typeof import("../src/core/markers");
    const paRow = "- [ ] Ship v2 <!-- pa id=pa222222 n=1 -->\n";
    const copyRow = "- [ ] Ship v2 <!-- pa id=copy1111 n=1 -->\n";
    const retired = applySynthesis(`${copyRow}${paRow}`, "", 1, {
      summary_md: "Drop",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    }, { ownershipTodos: [todoOwnershipToken(paRow)] });
    expect(retired.todos).toBe(copyRow);

    const preC2Retained = applySynthesis("\uFEFF- [ ] Drop me <!-- pa id=drop1111 n=1 -->\n- [ ] Keep me <!-- pa id=keep2222 n=1 -->", "", 1, {
      summary_md: "Keep",
      todo_adds: ["Keep me", "New one"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(preC2Retained.ownedTodos).toHaveLength(2);
    expect(preC2Retained.ownedTodos.some((t) => t.startsWith("id:keep2222:"))).toBe(true);

    // 4. Retiring a PA task with a surviving human sub-bullet preserves the PA task so the sub-bullet isn't reparented.
    const withSubNote = "- [ ] Prev task\n- [ ] Obsolete PA <!-- pa id=pa333333 n=1 -->\n  - human sub-bullet\n";
    const keptSubNote = applySynthesis(withSubNote, "", 1, {
      summary_md: "Drop",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(keptSubNote.todos).toBe(withSubNote);

    // 5. Duplicate ID with renamed copy pasted ABOVE the verified original keeps the original ID on the original row.
    const origOwned = "- [ ] Original <!-- pa id=orig1111 n=1 -->\n";
    const renamedAbove = "- [ ] Renamed copy <!-- pa id=orig1111 n=1 -->\n";
    const adoptedDup = adoptTodosText(`${renamedAbove}${origOwned}`, {
      ownedTokensForNote: (id) => (id === 1 ? [todoOwnershipToken(origOwned)] : undefined),
    });
    const dupTasks = parseTodoLines(adoptedDup.content).tasks;
    expect(dupTasks[0]?.marker?.id).not.toBe("orig1111");
    expect(dupTasks[1]?.marker?.id).toBe("orig1111");

    // 6. UTF-8 BOM in wishes.md does not expose a partial marker or lose the stable ID.
    const bomWishes = "\uFEFF## Feature\n\n- ⬜ BOM wish <!-- pa id=wbom1234 -->\n";
    expect(parseWishes(bomWishes).sections[0]?.wishes[0]).toMatchObject({ id: "wbom1234", textMd: "BOM wish" });
  });

  test("R7 regressions: compacted safeRemoveTodoLines, preserved-row & exact-index ownership, Setext heading guard, non-task outerEndLine, BOM wishes add/edit, note-scoped adoption", () => {
    const { todoOwnershipToken } = require("../src/core/markers") as typeof import("../src/core/markers");

    // 1. Dropping PA parent + PA child with a surviving human note removes ONLY PA child and keeps PA parent + its ownership!
    const paParentChildNote = [
      "- [ ] Prev human",
      "- [ ] PA parent <!-- pa id=p1111111 n=1 -->",
      "  - [ ] PA child <!-- pa id=c1111111 n=1 -->",
      "  - human note",
      "",
    ].join("\n");
    const droppedPair = applySynthesis(paParentChildNote, "", 1, {
      summary_md: "Drop pair",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    }, {
      ownershipTodos: [
        todoOwnershipToken("- [ ] PA parent <!-- pa id=p1111111 n=1 -->\n"),
        todoOwnershipToken("  - [ ] PA child <!-- pa id=c1111111 n=1 -->\n"),
      ],
    });
    expect(droppedPair.todos).toBe("- [ ] Prev human\n- [ ] PA parent <!-- pa id=p1111111 n=1 -->\n  - human note\n");
    expect(droppedPair.ownedTodos).toEqual([todoOwnershipToken("- [ ] PA parent <!-- pa id=p1111111 n=1 -->\n")]);

    // 2. Exact-index ownership never claims an unowned renamed copy sharing a duplicate ID when adoption is skipped.
    const dupOpenCopy = "- [ ] Renamed copy <!-- pa id=dup11111 n=1 -->\n- [ ] Original <!-- pa id=dup11111 n=1 -->\n";
    const origTok = todoOwnershipToken("- [ ] Original <!-- pa id=dup11111 n=1 -->\n");
    const retainedDup = applySynthesis(dupOpenCopy, "", 1, {
      summary_md: "Keep",
      todo_adds: ["Original"],
      todo_completes: [],
      timeline_entries: [],
    }, { ownershipTodos: [origTok] });
    expect(retainedDup.ownedTodos).toEqual([origTok]);

    // 3. Retiring a PA task between a paragraph and `---` inserts a blank separator instead of turning the paragraph into a Setext heading.
    const setextTrap = "Intro paragraph\n- [ ] Retire me <!-- pa id=r1111111 n=1 -->\n---\n";
    const retiredSetext = applySynthesis(setextTrap, "", 1, {
      summary_md: "Retire",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(parseTodoLines(retiredSetext.todos).headingSignatures).toEqual([]);
    expect(retiredSetext.todos).toBe("Intro paragraph\n\n---\n");

    // 4. BOM-invariant ownership hash stays valid when a task moves on or off line 0.
    const bomLine = "\uFEFF- [ ] Task <!-- pa id=b1111111 n=2 -->\n";
    const plainLine = "- [ ] Task <!-- pa id=b1111111 n=2 -->\n";
    expect(todoOwnershipToken(bomLine)).toBe(todoOwnershipToken(plainLine));

    // 5. Adding a task after a non-task parent bullet containing a nested task + note inserts AFTER the parent's note.
    const nonTaskParent = "- Phase 1\n  - [ ] Write spec\n  - note for Phase 1\n";
    expect(applyTodoEdit(nonTaskParent, { type: "add", text: "Brand new" }))
      .toBe("- Phase 1\n  - [ ] Write spec\n  - note for Phase 1\n- [ ] Brand new\n");

    // 6. BOM-prefixed wishes: adding after line-1 wish never injects mid-file BOM, and `# Waiting on the user` is recognized.
    const bomLine1Wish = "\uFEFF- ⬜ First wish <!-- pa id=w1111111 -->\n";
    const addedAfterBom = applyWishEdit(bomLine1Wish, { type: "add", sectionLine: null, status: "open", text: "Second wish" });
    expect(addedAfterBom).toBe("\uFEFF- ⬜ First wish <!-- pa id=w1111111 -->\n- ⬜ Second wish\n");
    const bomWaiting = "\uFEFF# Waiting on the user\n\n- ⬜ Confirm\n";
    const addedBeforeWaiting = applyWishEdit(bomWaiting, { type: "add", sectionLine: null, status: "open", text: "New wish" });
    expect(addedBeforeWaiting.startsWith("\uFEFF## Wishes\n\n- ⬜ New wish\n\n# Waiting on the user\n")).toBe(true);

    // 7. Note-scoped ownership reservation in adoptTodosText works across different meetings on the same file.
    const m1Orig = "- [ ] M1 original <!-- pa id=m1111111 n=1 -->\n";
    const m1CopyAbove = "- [ ] M1 renamed copy <!-- pa id=m1111111 n=1 -->\n";
    const adoptedCross = adoptTodosText(`${m1CopyAbove}${m1Orig}`, {
      ownedTokensForNote: (id) => (id === 1 ? [todoOwnershipToken(m1Orig)] : undefined),
    });
    const crossTasks = parseTodoLines(adoptedCross.content).tasks;
    expect(crossTasks[0]?.marker?.id).not.toBe("m1111111");
    expect(crossTasks[1]?.marker?.id).toBe("m1111111");
  });

  test("R8 structural fixes: ambiguity never touches, note-scoped only, shared AST invariant, AST text-span wish toggle", () => {
    const { todoOwnershipToken } = require("../src/core/markers") as typeof import("../src/core/markers");

    // 1. Identical copy of a marked task pasted above its original is ambiguous: adopt rekeys BOTH copies (severing old ID), and replay deletes neither.
    const dupLine = "- [ ] Same task <!-- pa id=same1111 n=1 -->\n";
    const dupDoc = `## My checklist\n\n${dupLine}\n## Original\n\n${dupLine}`;
    const tok = todoOwnershipToken(dupLine);
    const adoptedAmb = adoptTodosText(dupDoc, {
      ownedTokensForNote: (id) => (id === 1 ? [tok] : undefined),
    });
    const ambIds = parseTodoLines(adoptedAmb.content).tasks.map((t) => t.marker?.id);
    expect(ambIds).toHaveLength(2);
    expect(ambIds[0]).not.toBe("same1111");
    expect(ambIds[1]).not.toBe("same1111");
    expect(ambIds[0]).not.toBe(ambIds[1]);
    const replayedAmb = applySynthesis(dupDoc, "", 1, {
      summary_md: "Drop",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    }, { ownershipTodos: [tok] });
    expect(replayedAmb.todos).toBe(dupDoc);

    // 2. Retiring a task with a surviving human note preserves it; once the note is gone, ownership still allows retiring it.
    const withNote = "- [ ] Old task <!-- pa id=old11111 n=1 -->\n  - human note\n";
    const oldTok = todoOwnershipToken("- [ ] Old task <!-- pa id=old11111 n=1 -->\n");
    const retired = applySynthesis(withNote, "", 1, {
      summary_md: "Drop",
      todo_adds: [],
      todo_completes: [],
      timeline_entries: [],
    }, { ownershipTodos: [oldTok] });
    expect(retired.todos).toBe(withNote);
    expect(retired.ownedTodos).toEqual([oldTok]);

    // 3. writeTodoEdit delete refuses structural damage (Setext heading creation or reparenting a human sub-bullet).
    const editRoot = tempDir("pa-c2-r8-edit-");
    const setextPath = join(editRoot, "setext.md");
    const setextDoc = "Intro\n- [ ] Delete me\n---\n";
    writeFileSync(setextPath, setextDoc);
    expect(writeTodoEdit(setextPath, setextPath, todosRevision(setextPath, setextDoc), { type: "delete", line: 2, current: "Delete me" }, () => {})).toBe("unsupported");
    expect(readFileSync(setextPath, "utf8")).toBe(setextDoc);

    const subBulletPath = join(editRoot, "sub.md");
    const subBulletDoc = "- [ ] Prev\n- [ ] Delete me\n  - keep with me\n";
    writeFileSync(subBulletPath, subBulletDoc);
    expect(writeTodoEdit(subBulletPath, subBulletPath, todosRevision(subBulletPath, subBulletDoc), { type: "delete", line: 2, current: "Delete me" }, () => {})).toBe("unsupported");
    expect(readFileSync(subBulletPath, "utf8")).toBe(subBulletDoc);

    // 4. applyWishEdit preserves 🔁 inside inline code AND strips 🔁 on unmarked reopened wishes containing inline code.
    const codeWithReopen = "- ✅ Run `step. 🔁 now` <!-- pa id=wcode111 -->\n";
    const doneWithCode = applyWishEdit(codeWithReopen, { type: "set", line: 1, textMd: "Run `step. 🔁 now`", status: "done" });
    expect(doneWithCode).toBe("- ✅ Run `step. 🔁 now` <!-- pa id=wcode111 -->\n");
    const unmarkedWithCode = "- ✅ Run `step` 🔁\n";
    const doneUnmarked = applyWishEdit(unmarkedWithCode, { type: "set", line: 1, textMd: "Run `step` 🔁", status: "done" });
    expect(doneUnmarked).toBe("- ✅ Run `step`\n");
  });

  test("R9 regressions: pre-C2 duplicate copy, order-independent ownership, slot replacement with notes/continuations, multiline wish 🔁, mixed-bullet delete", () => {
    // 1. Pre-C2 meeting without persisted ownership tokens never claims either identical copy after adoption.
    const preC2Copy = "## My checklist\n\n- [ ] Follow up <!-- pa id=aaaa1111 n=1 -->\n\n## Original\n\n- [ ] Follow up <!-- pa id=bbbb2222 n=1 -->\n";
    const resync1 = applySynthesis(preC2Copy, "", 1, {
      summary_md: "Same",
      todo_adds: ["Follow up"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(resync1.todos).toBe(preC2Copy);
    expect(resync1.ownedTodos).toEqual([]);

    // 2. Order-independent ownership resolution excludes rows implicated in an ambiguous token regardless of token order.
    const spacedRows = "- [ ] Task  <!-- pa id=aaaa1111 n=1 -->\n- [ ] Task <!-- pa id=bbbb2222 n=1 -->\n";
    const narrowTok = Bun.CryptoHasher.hash("sha256", "- [ ] Task  <!-- pa:n1 -->\n", "hex");
    const broadTok = Bun.CryptoHasher.hash("sha256", "- [ ] Task <!-- pa:n1 -->\n", "hex");
    expect(narrowTok).not.toBe(broadTok);
    const orderA = applySynthesis(spacedRows, "", 1, { summary_md: "Drop", todo_adds: [], todo_completes: [], timeline_entries: [] }, { ownershipTodos: [narrowTok, broadTok] });
    const orderB = applySynthesis(spacedRows, "", 1, { summary_md: "Drop", todo_adds: [], todo_completes: [], timeline_entries: [] }, { ownershipTodos: [broadTok, narrowTok] });
    expect(orderA.todos).toBe(spacedRows);
    expect(orderB.todos).toBe(spacedRows);
    expect(orderA.ownedTodos).toEqual([]);
    expect(orderB.ownedTodos).toEqual([]);

    // 3. Vacated slot with human sub-bullet or continuation is preserved (not hijacked) when new tasks are added.
    const withHumanCont = "- [ ] Old <!-- pa id=old11111 n=1 -->\n  human words**\n";
    const replacedCont = applySynthesis(withHumanCont, "", 1, {
      summary_md: "Replace",
      todo_adds: ["New **topic"],
      todo_completes: [],
      timeline_entries: [],
    });
    expect(replacedCont.todos).toContain("- [ ] Old <!-- pa id=old11111 n=1 -->\n  human words**\n");
    expect(replacedCont.todos).toContain("- [ ] New **topic <!-- pa id=");

    // 4. Multiline soft-wrapped reopened wish clears 🔁 on done toggle, and text edits preserve 🔁 inside inline code.
    const multilineWish = "- ✅ Fix sorting. 🔁 still broken\n  second line\n";
    const wishMeta = parseWishes(multilineWish).sections[0]!.wishes[0]!;
    const doneMultiline = applyWishEdit(multilineWish, { type: "set", line: 1, textMd: wishMeta.textMd, status: "done" });
    expect(parseWishes(doneMultiline).sections[0]?.wishes[0]?.status).toBe("done");
    const inlineCodeWish = "- ✅ Run `step. 🔁 now` <!-- pa id=wcode111 -->\n";
    const editedCodeWish = applyWishEdit(inlineCodeWish, { type: "set", line: 1, textMd: "Run `step. 🔁 now`", text: "Execute `step. 🔁 now`" });
    expect(editedCodeWish).toBe("- ✅ Execute `step. 🔁 now` <!-- pa id=wcode111 -->\n");

    // 5. Deleting a different-bullet item between same-bullet unordered lists succeeds in writeTodoEdit.
    const mixRoot = tempDir("pa-c2-r9-mix-");
    const mixPath = join(mixRoot, "mix.md");
    const mixDoc = "- [ ] Keep A\n* [ ] Delete me\n- [ ] Keep B\n";
    writeFileSync(mixPath, mixDoc);
    expect(writeTodoEdit(mixPath, mixPath, todosRevision(mixPath, mixDoc), { type: "delete", line: 2, current: "Delete me" }, () => {})).toBe("ok");
    expect(readFileSync(mixPath, "utf8")).toBe("- [ ] Keep A\n- [ ] Keep B\n");
  });

  test("R10 regressions: dropped ambiguity, pre-edit tick ambiguity, completed ownership, vacated PA subtree + add, failed slot fallback, wish bold/hardbreak/block-prefix, NBSP", () => {
    const { todoOwnershipToken } = require("../src/core/markers") as typeof import("../src/core/markers");

    // 1. Ambiguous token is dropped from active ownership so deleting the original later never deletes the personal copy.
    const dupLine = "- [ ] Task <!-- pa id=dup11111 n=1 -->\n";
    const dupTok = todoOwnershipToken(dupLine);
    const resyncDup = applySynthesis(`${dupLine}${dupLine}`, "", 1, { summary_md: "Same", todo_adds: ["Task"], todo_completes: [], timeline_entries: [] }, { ownershipTodos: [dupTok] });
    expect(resyncDup.ownedTodos).toEqual([]);
    const afterOrigDeleted = applySynthesis(dupLine, "", 1, { summary_md: "Drop", todo_adds: [], todo_completes: [], timeline_entries: [] }, { ownershipTodos: resyncDup.ownedTodos });
    expect(afterOrigDeleted.todos).toBe(dupLine);

    // 2. Ticking one copy in writeTodoEdit preserves pre-edit ambiguity and rekeys BOTH rows so neither inherits dup11111.
    const preEditAdopted = adoptTodosText(`- [x] Task <!-- pa id=dup11111 n=1 -->\n${dupLine}`, {
      ownedTokensForNote: (id) => (id === 1 ? [dupTok] : undefined),
      preEditText: `${dupLine}${dupLine}`,
    });
    const preEditIds = parseTodoLines(preEditAdopted.content).tasks.map((t) => t.marker?.id);
    expect(preEditAdopted.changed).toBe(true);
    expect(preEditIds[0]).not.toBe("dup11111");
    expect(preEditIds[1]).not.toBe("dup11111");
    expect(preEditIds[0]).not.toBe(preEditIds[1]);

    // 3. Verified completed task keeps its ownership across an unchanged resync.
    const doneRow = "- [x] Shipped <!-- pa id=done1111 n=1 -->\n";
    const doneTok = todoOwnershipToken(doneRow);
    const resyncDone = applySynthesis(doneRow, "", 1, { summary_md: "Same", todo_adds: ["Shipped"], todo_completes: [], timeline_entries: [] }, { ownershipTodos: [doneTok] });
    expect(resyncDone.ownedTodos).toEqual([doneTok]);

    // 4. Vacated PA parent + vacated PA child with a new addition deletes BOTH old rows and appends the new task at top level.
    const paSubtree = "- [ ] Old parent <!-- pa id=p1111111 n=1 -->\n  - [ ] Old child <!-- pa id=c2222222 n=1 -->\n- [ ] Keep\n";
    const replacedSubtree = applySynthesis(paSubtree, "", 1, { summary_md: "Swap", todo_adds: ["New top"], todo_completes: [], timeline_entries: [] });
    expect(parseTodoLines(replacedSubtree.todos).tasks.map((t) => `${t.indent}${t.text}`)).toEqual(["Keep", "New top"]);

    // 5. Failed slot candidate ("Fix <!DOCTYPE x") does not strand Old 1 or poison valid sibling ("Good task").
    const slotDoc = "- [ ] Old 1 <!-- pa id=old11111 n=1 -->\n- [ ] Keep human\n";
    const resSlot = applySynthesis(slotDoc, "", 1, { summary_md: "Mix", todo_adds: ["Fix <!DOCTYPE x", "Good task"], todo_completes: [], timeline_entries: [] });
    expect(parseTodoLines(resSlot.todos).tasks.map((t) => t.text)).toEqual(["Good task", "Keep human"]);

    // 6. Bold punctuation, trailing 2-space hard break, and block-prefix text edits all clear 🔁 cleanly.
    const boldWish = "- ✅ **Fix sorting.** 🔁 still broken\n  second line\n";
    expect(parseWishes(applyWishEdit(boldWish, { type: "set", line: 1, textMd: parseWishes(boldWish).sections[0]!.wishes[0]!.textMd, status: "done" })).sections[0]?.wishes[0]?.status).toBe("done");
    const hbWish = "- ✅ Fix sorting 🔁  \n  second line\n";
    expect(parseWishes(applyWishEdit(hbWish, { type: "set", line: 1, textMd: parseWishes(hbWish).sections[0]!.wishes[0]!.textMd, status: "done" })).sections[0]?.wishes[0]?.status).toBe("done");
    const blockWish = "- ✅ Old text <!-- pa id=w1111111 -->\n";
    const blockEdited = applyWishEdit(blockWish, { type: "set", line: 1, textMd: "Old text", text: "# Heading. 🔁 still broken" });
    expect(parseWishes(blockEdited).sections[0]?.wishes[0]?.status).toBe("done");

    // 7. Adoption preserves trailing Unicode nonbreaking space (\u00A0).
    const nbspDoc = "- [ ] Keep nbsp\u00A0\n";
    const adoptedNbsp = adoptTodosText(nbspDoc);
    expect(adoptedNbsp.content).toMatch(/^- \[ \] Keep nbsp\u00A0 <!-- pa id=[0-9a-f]{8} -->\n$/);
  });

  test("R11 regressions: pendingTodos retry recovery, self-completion ownership, NBSP legacy hash, prompt-time adoption, wish statusText parity & marker guard", async () => {
    const { todoOwnershipToken } = require("../src/core/markers") as typeof import("../src/core/markers");

    // 1. Self-completing a verified open task carries forward the updated [x] ownership token.
    const openRow = "- [ ] Ship release <!-- pa id=ship1111 n=1 -->\n";
    const openTok = todoOwnershipToken(openRow);
    const selfDone = applySynthesis(openRow, "", 1, {
      summary_md: "Done",
      todo_adds: [],
      todo_completes: ["Ship release"],
      timeline_entries: [],
    }, { ownershipTodos: [openTok] });
    expect(selfDone.todos).toBe("- [x] Ship release <!-- pa id=ship1111 n=1 -->\n");
    expect(selfDone.ownedTodos).toEqual([todoOwnershipToken("- [x] Ship release <!-- pa id=ship1111 n=1 -->\n")]);

    // 2. Legacy hash fallback preserves trailing NBSP so adding NBSP invalidates legacy ownership.
    const origLegacyHash = Bun.CryptoHasher.hash("sha256", "- [ ] Follow up <!-- pa:n1 -->\n", "hex");
    expect(matchesTodoOwnershipHash("- [ ] Follow up\u00A0 <!-- pa id=abcd1234 n=1 -->\n", 1, [origLegacyHash])).toBe(false);

    // 3. Wish statusText parity: all 4 reopened forms + HTML entity clear to done; inline-code period does not strip literal 🔁; marker-swallowing rename throws.
    for (const md of [
      "- ✅ **Fix sorting 🔁**\n",
      "- ✅ **Fix sorting. 🔁** still broken\n",
      "- ✅ Fix sorting 🔁\\\n  second line\n",
      "- ✅ Fix sorting. **🔁 still broken**\n",
      "- ✅ Fix. &#128257; still broken\n",
    ]) {
      const wish = parseWishes(md).sections[0]!.wishes[0]!;
      expect(wish.status).toBe("reopened");
      const edited = applyWishEdit(md, { type: "set", line: 1, textMd: wish.textMd, status: "done" });
      expect(parseWishes(edited).sections[0]?.wishes[0]?.status).toBe("done");
    }
    const literalArrow = "- ✅ Keep `foo.` 🔁 details\n";
    const literalWish = parseWishes(literalArrow).sections[0]!.wishes[0]!;
    expect(literalWish.status).toBe("done");
    expect(applyWishEdit(literalArrow, { type: "set", line: 1, textMd: literalWish.textMd, status: "done" })).toBe(literalArrow);
    expect(() =>
      applyWishEdit("- ✅ Old <!-- pa id=w1111111 -->\n", { type: "set", line: 1, textMd: "Old", text: "Fix <!DOCTYPE x" }),
    ).toThrow(WishEditError);

    // 4. Prompt-time adoption + pendingTodos retry recovery across replay.save().
    const root = tempDir("pa-c2-r11-");
    const projectRoot = join(root, "proj");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, "todos.md");
    writeFileSync(todosPath, "- [ ] Existing human\n");
    const route = ProjectRouteSchema.parse({
      id: "proj",
      name: "Proj",
      root_path: projectRoot,
      todos_path: "todos.md",
      timeline_path: "timeline.md",
      notes_dir: ".personal-assistant/notes",
      raw_transcripts_dir: ".personal-assistant/raw",
    });
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const classification: MeetingClassification = {
      project_id: "proj",
      confidence: 0.99,
      slug: "proj",
      reason: "test",
      one_line_summary: "Sync",
      participants: ["Anton"],
      suggested_new_folder_slug: "proj",
      candidate_project_ids: ["proj"],
    };
    let seenPrompt = "";
    const storedReplay: { output?: SynthesisOutput; pendingTodos?: string[]; pendingTodosSha?: string } = {};
    const replay = {
      load: () => storedReplay.output,
      loadPendingTodos: () => (storedReplay.pendingTodos ? { todos: storedReplay.pendingTodos, sha: storedReplay.pendingTodosSha } : undefined),
      save: (output: SynthesisOutput) => {
        storedReplay.output = output;
      },
      savePendingTodos: (todos: readonly string[], sha: string) => {
        storedReplay.pendingTodos = [...new Set([...(storedReplay.pendingTodos ?? []), ...todos])];
        storedReplay.pendingTodosSha = sha;
      },
      restorePendingTodos: (prev: { todos: readonly string[]; sha?: string } | undefined) => {
        storedReplay.pendingTodos = prev ? [...prev.todos] : undefined;
        storedReplay.pendingTodosSha = prev?.sha;
      },
    };
    const first = await synthesizeMeeting({
      note: sampleNote(91, "Prompt adopt"),
      route,
      classification,
      config,
      complete: (async (_t, prompt) => {
        seenPrompt = prompt;
        return {
          data: { summary_md: "Sync", todo_adds: ["New PA task"], todo_completes: [], timeline_entries: [] },
          providerId: "anthropic",
          model: "test",
        };
      }) as Complete,
      backupDir: join(root, "backups"),
      homeDir: root,
      isFileAllowed: () => true,
      stillCurrent: () => true,
      replay,
    });
    expect(seenPrompt).toMatch(/- \[ \] Existing human <!-- pa id=[0-9a-f]{8} -->/);
    expect(first!.ownership.todos).toHaveLength(1);
    // Simulate a retry where todos.md already has the written task, stored ownership is empty, and pendingTodos is in replay.
    const retried = await synthesizeMeeting({
      note: sampleNote(91, "Prompt adopt"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "Unused", todo_adds: [], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      isFileAllowed: () => true,
      stillCurrent: () => true,
      ownership: { ...first!.ownership, todos: [] },
      replay,
    });
    expect(retried!.ownership.todos).toEqual(first!.ownership.todos);
  }, 15_000);

  test("R12 regressions: legacy hash revocation/promotion, rejected write recovery guard, wish escape/entity/emphasis/repeat parity, prompt-time abort", async () => {
    // 1. Adopting two identical legacy rows backed by the same legacy hash revokes that legacy hash permanently.
    const legacyRow = "- [ ] Ship <!-- pa:n1 -->\n";
    const legacyHash = Bun.CryptoHasher.hash("sha256", legacyRow, "hex");
    const dupLegacy = adoptTodosText(`${legacyRow}${legacyRow}`, {
      ownedTokensForNote: (id) => (id === 1 ? [legacyHash] : undefined),
    });
    expect(dupLegacy.ownershipUpdates).toEqual([{ noteId: 1, revoke: [legacyHash], replace: [] }]);
    // Unique legacy row promotes its legacy hash to an ID-scoped token.
    const uniqueLegacy = adoptTodosText(legacyRow, {
      ownedTokensForNote: (id) => (id === 1 ? [legacyHash] : undefined),
    });
    expect(uniqueLegacy.ownershipUpdates).toHaveLength(1);
    expect(uniqueLegacy.ownershipUpdates[0]?.revoke).toEqual([]);
    expect(uniqueLegacy.ownershipUpdates[0]?.replace[0]?.from).toBe(legacyHash);
    expect(uniqueLegacy.ownershipUpdates[0]?.replace[0]?.to).toMatch(/^id:[0-9a-f]{8}:/);

    // 2. Wish mapTextNodeChars & stripReopenedByStatusChars: escaped backslashes, &amp;, #X hex, bold opener, repeated 🔁.
    expect(applyWishEdit("- ✅ Path \\\\ 🔁\n", { type: "set", line: 1, textMd: "Path \\\\ 🔁", status: "done" })).toBe("- ✅ Path \\\\\n");
    expect(applyWishEdit("- ✅ Path \\\\\\\\ 🔁\n", { type: "set", line: 1, textMd: "Path \\\\\\\\ 🔁", status: "done" })).toBe("- ✅ Path \\\\\\\\\n");
    expect(applyWishEdit("- ✅ A &amp; B 🔁\n", { type: "set", line: 1, textMd: "A &amp; B 🔁", status: "done" })).toBe("- ✅ A &amp; B\n");
    expect(applyWishEdit("- ✅ &amp; 🔁x amp; foo 🔁\n", { type: "set", line: 1, textMd: "&amp; 🔁x amp; foo 🔁", status: "done" })).toBe("- ✅ &amp; 🔁x amp; foo\n");
    expect(applyWishEdit("- ✅ Fix. &#X1F501; later\n", { type: "set", line: 1, textMd: "Fix. &#X1F501; later", status: "done" })).toBe("- ✅ Fix. later\n");
    expect(applyWishEdit("- ✅ Fix. **🔁 still broken**\n", { type: "set", line: 1, textMd: "Fix. **🔁 still broken**", status: "done" })).toBe("- ✅ Fix. **still broken**\n");
    expect(applyWishEdit("- ✅ Done 🔁 🔁\n", { type: "set", line: 1, textMd: "Done 🔁 🔁", status: "done" })).toBe("- ✅ Done\n");

    // 3. Prompt-time adoption does not mutate disk when stillCurrent() is false.
    const root = tempDir("pa-c2-r12-");
    const projectRoot = join(root, "proj");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, "todos.md");
    writeFileSync(todosPath, "- [ ] Untouched human\n");
    const route = ProjectRouteSchema.parse({
      id: "proj",
      name: "Proj",
      root_path: projectRoot,
      todos_path: "todos.md",
      timeline_path: "timeline.md",
      notes_dir: ".personal-assistant/notes",
      raw_transcripts_dir: ".personal-assistant/raw",
    });
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const classification: MeetingClassification = {
      project_id: "proj",
      confidence: 0.99,
      slug: "proj",
      reason: "test",
      one_line_summary: "Sync",
      participants: ["Anton"],
      suggested_new_folder_slug: "proj",
      candidate_project_ids: ["proj"],
    };
    const aborted = await synthesizeMeeting({
      note: sampleNote(92, "Abort"),
      route,
      classification,
      config,
      complete: fakeComplete({ summary_md: "x", todo_adds: [], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      isFileAllowed: () => true,
      stillCurrent: () => false,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(aborted).toBeNull();
    expect(readFileSync(todosPath, "utf8")).toBe("- [ ] Untouched human\n");
    expect(existsSync(join(projectRoot, PA_DIR))).toBe(false);
  }, 15_000);

  test("R13 regressions: BOM legacy moved row, MAX_BYTES no phantom promote, triage_items ownership updates, live loadOwnershipTodos mid-flight, wish repeat-hb/nested-emph/tab", async () => {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const { applyNoteOwnershipUpdates, readNoteOwnedTodoTokens } = require("../src/ingest/openwhispr/watcher") as typeof import("../src/ingest/openwhispr/watcher");

    // 1. Pre-C2 BOM legacy hash moved off line 0 still matches so adoption revokes duplicates.
    const bomLegacyHash = Bun.CryptoHasher.hash("sha256", "\uFEFF- [ ] Task <!-- pa:n1 -->\n", "hex");
    const movedDup = "\uFEFF# Todos\n- [ ] Task <!-- pa:n1 -->\n- [ ] Task <!-- pa:n1 -->\n";
    expect(matchesTodoOwnershipHash("- [ ] Task <!-- pa:n1 -->\n", 1, [bomLegacyHash])).toBe(true);
    const adoptedBomDup = adoptTodosText(movedDup, { ownedTokensForNote: (id) => (id === 1 ? [bomLegacyHash] : undefined) });
    expect(adoptedBomDup.ownershipUpdates).toEqual([{ noteId: 1, revoke: [bomLegacyHash], replace: [] }]);

    // 2. writeTodoEdit near MAX_BYTES skips adoption without promoting unwritten IDs.
    const bigRoot = tempDir("pa-c2-r13-max-");
    const bigPath = join(bigRoot, "todos.md");
    const legacyLine = "- [ ] Ship <!-- pa:n1 -->\n";
    const legacyHash = Bun.CryptoHasher.hash("sha256", legacyLine, "hex");
    const padLine = `- [ ] ${"x".repeat(80)}\n`;
    const padCount = Math.floor((1024 * 1024 - 100) / padLine.length);
    const nearMaxDoc = `${legacyLine}${padLine.repeat(padCount)}`;
    writeFileSync(bigPath, nearMaxDoc);
    let capturedUpdates: readonly { noteId: number; revoke: readonly string[]; replace: readonly { from: string; to: string }[] }[] = [];
    const bigRes = writeTodoEdit(
      bigPath,
      bigPath,
      todosRevision(bigPath, nearMaxDoc),
      { type: "set", line: 2, current: "x".repeat(80), done: true },
      () => {},
      {
        adopt: {
          projectRoot: bigRoot,
          projectId: "big",
          allowedRoots: [bigRoot],
          relPath: "todos.md",
          ownedTokensForNote: (id) => (id === 1 ? [legacyHash] : undefined),
          onOwnershipUpdate: (u) => {
            capturedUpdates = u;
          },
        },
      },
    );
    expect(bigRes).toBe("ok");
    expect(capturedUpdates.every((u) => u.replace.length === 0)).toBe(true);

    // 3. triage_items.ownership_json is read by readNoteOwnedTodoTokens and patched by applyNoteOwnershipUpdates.
    const db = new Database(":memory:");
    db.run("CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.run("CREATE TABLE triage_items (id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, status TEXT NOT NULL, ownership_json TEXT)");
    const filedObj = {
      root: "/tmp/p",
      route: ProjectRouteSchema.parse({ id: "p", root_path: "/tmp/p", notes_dir: ".meetings", raw_transcripts_dir: ".meetings/raw", todos_path: "todos.md", timeline_path: "timeline.md" }),
      classification: { project_id: "p", confidence: 0.9, slug: "p", reason: "r", one_line_summary: "s", participants: [], suggested_new_folder_slug: "p", candidate_project_ids: ["p"] },
      ownership: { raw: "r", note: "n", todos: [legacyHash], timeline: null, backups: [] },
    };
    db.run("INSERT INTO triage_items (id, note_id, status, ownership_json) VALUES (?, ?, 'pending', ?)", ["t1", 7, JSON.stringify(filedObj)]);
    expect(readNoteOwnedTodoTokens(db, 7)).toEqual([legacyHash]);
    applyNoteOwnershipUpdates(db, [{ noteId: 7, revoke: [legacyHash], replace: [] }]);
    expect(readNoteOwnedTodoTokens(db, 7)).toEqual([]);
    db.close();

    // 4. Wish stripping handles repeated 🔁 before backslash hard break, nested emphasis, and tab after opener.
    const repeatHb = "- ✅ Fix sorting 🔁 🔁\\\n  second line\n";
    expect(parseWishes(applyWishEdit(repeatHb, { type: "set", line: 1, textMd: parseWishes(repeatHb).sections[0]!.wishes[0]!.textMd, status: "done" })).sections[0]?.wishes[0]?.status).toBe("done");
    expect(applyWishEdit("- ✅ Fix ***🔁***\n", { type: "set", line: 1, textMd: "Fix ***🔁***", status: "done" })).toBe("- ✅ Fix\n");
    expect(applyWishEdit("- ✅ Fix __*🔁*__\n", { type: "set", line: 1, textMd: "Fix __*🔁*__", status: "done" })).toBe("- ✅ Fix\n");
    expect(applyWishEdit("- ✅ Fix. **🔁\tstill broken**\n", { type: "set", line: 1, textMd: "Fix. **🔁\tstill broken**", status: "done" })).toBe("- ✅ Fix. **still broken**\n");

    // 5. Mid-flight revocation via loadOwnershipTodos prevents deleting a surviving copy after await complete().
    const liveRoot = tempDir("pa-c2-r13-live-");
    const projectRoot = join(liveRoot, "proj");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, "todos.md");
    const dupTask = "- [ ] Task <!-- pa:n1 -->\n";
    const dupHash = Bun.CryptoHasher.hash("sha256", dupTask, "hex");
    writeFileSync(todosPath, `${dupTask}${dupTask}`);
    let liveStored: string[] = [dupHash];
    const route = ProjectRouteSchema.parse({
      id: "proj",
      name: "Proj",
      root_path: projectRoot,
      todos_path: "todos.md",
      timeline_path: "timeline.md",
      notes_dir: ".personal-assistant/notes",
      raw_transcripts_dir: ".personal-assistant/raw",
    });
    const config = ConfigSchema.parse({ version: 1, roots: { privat: liveRoot, projects: liveRoot } });
    const classification: MeetingClassification = {
      project_id: "proj",
      confidence: 0.99,
      slug: "proj",
      reason: "test",
      one_line_summary: "Sync",
      participants: ["Anton"],
      suggested_new_folder_slug: "proj",
      candidate_project_ids: ["proj"],
    };
    await synthesizeMeeting({
      note: sampleNote(1, "Mid-flight"),
      route,
      classification,
      config,
      hasOpenTodoSession: () => true,
      loadOwnershipTodos: () => liveStored,
      ownership: { raw: "r", note: "n", todos: [dupHash], timeline: null, backups: [] },
      complete: (async () => {
        // Simulate concurrent app delete of copy 1 + adoption upgrading copy 2 and revoking dupHash in DB.
        writeFileSync(todosPath, "- [ ] Task <!-- pa id=surv1111 n=1 -->\n");
        liveStored = [];
        return {
          data: { summary_md: "Drop", todo_adds: [], todo_completes: [], timeline_entries: [] },
          providerId: "anthropic",
          model: "test",
        };
      }) as Complete,
      backupDir: join(liveRoot, "backups"),
      homeDir: liveRoot,
      isFileAllowed: () => true,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(todosPath, "utf8")).toBe("- [ ] Task <!-- pa id=surv1111 n=1 -->\n");
  }, 15_000);

  test("R14 regressions: crashed-first-run human-edit retry, cross-project scoping, snapshot kept on post-commit callback error, cross-file dedup, wish overlap/nested/NBSP", async () => {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const { applyNoteOwnershipUpdates, readNoteOwnedTodoTokens } = require("../src/ingest/openwhispr/watcher") as typeof import("../src/ingest/openwhispr/watcher");

    // 1. Crashed first run + human rename before retry preserves the human edit (does not overwrite via marker-only fallback).
    const root = tempDir("pa-c2-r14-");
    const projectRoot = join(root, "proj");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, "init", "-q");
    const todosPath = join(projectRoot, "todos.md");
    const firstPublished = "- [ ] Ship <!-- pa id=e3689895 n=1 -->\n";
    const humanEdited = "- [ ] Ship after QA <!-- pa id=e3689895 n=1 -->\n";
    const firstTok = `id:e3689895:${todoOwnershipHash(firstPublished)}`;
    writeFileSync(todosPath, humanEdited);
    const route = ProjectRouteSchema.parse({
      id: "proj",
      name: "Proj",
      root_path: projectRoot,
      todos_path: "todos.md",
      timeline_path: "timeline.md",
      notes_dir: ".personal-assistant/notes",
      raw_transcripts_dir: ".personal-assistant/raw",
    });
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const classification: MeetingClassification = {
      project_id: "proj",
      confidence: 0.99,
      slug: "proj",
      reason: "test",
      one_line_summary: "Sync",
      participants: ["Anton"],
      suggested_new_folder_slug: "proj",
      candidate_project_ids: ["proj"],
    };
    const cachedOut: SynthesisOutput = { summary_md: "Sync", todo_adds: ["Ship"], todo_completes: [], timeline_entries: [] };
    await synthesizeMeeting({
      note: sampleNote(1, "Retry"),
      route,
      classification,
      config,
      complete: fakeComplete(cachedOut),
      backupDir: join(root, "backups"),
      homeDir: root,
      isFileAllowed: () => true,
      stillCurrent: () => true,
      replay: {
        load: () => cachedOut,
        save: () => {},
        loadPendingTodos: () => ({
          todos: [firstTok],
          sha: Bun.CryptoHasher.hash("sha256", firstPublished, "hex"),
          path: todosPath,
          adds: { ship: "e3689895" },
        }),
      },
    });
    expect(readFileSync(todosPath, "utf8")).toBe(humanEdited);

    // 2. Cross-project scoping prevents Project B from reading or revoking Project A's tokens.
    const db = new Database(":memory:");
    db.run("CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.run("CREATE TABLE note_sync_state (note_id INTEGER PRIMARY KEY, routed_project_id TEXT, routed_root TEXT)");
    db.run("CREATE TABLE triage_items (id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, status TEXT NOT NULL, ownership_json TEXT)");
    db.run("INSERT INTO note_sync_state (note_id, routed_project_id, routed_root) VALUES (1, 'projA', '/tmp/a')");
    db.run("INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, 1)", [
      "openwhispr_ownership:1",
      JSON.stringify({ raw: "r", note: "n", todos: ["tokA"], todosPath: "/tmp/a/todos.md", timeline: null }),
    ]);
    const scopeB = { projectId: "projB", projectRoot: "/tmp/b", absPath: "/tmp/b/todos.md", isTodoTarget: true };
    const scopeA = { projectId: "projA", projectRoot: "/tmp/a", absPath: "/tmp/a/todos.md", isTodoTarget: true };
    expect(readNoteOwnedTodoTokens(db, 1, scopeB)).toBeUndefined();
    applyNoteOwnershipUpdates(db, [{ noteId: 1, revoke: ["tokA"], replace: [] }], () => 2, scopeB);
    expect(readNoteOwnedTodoTokens(db, 1, scopeA)).toEqual(["tokA"]);
    db.close();

    // 3. Post-atomicWrite onOwnershipUpdate failure does NOT erase the permanent pre-adoption snapshot.
    const snapRoot = tempDir("pa-c2-r14-snap-");
    const snapTodos = join(snapRoot, "todos.md");
    const legacyLine1 = "- [ ] Legacy task <!-- pa:n1 -->\n";
    const legacyBefore = `${legacyLine1}- [ ] Other task\n`;
    writeFileSync(snapTodos, legacyBefore);
    expect(() =>
      writeTodoEdit(
        snapTodos,
        snapTodos,
        todosRevision(snapTodos, legacyBefore),
        { type: "set", line: 2, current: "Other task", done: true },
        () => {},
        {
          adopt: {
            projectRoot: snapRoot,
            projectId: "snap",
            allowedRoots: [snapRoot],
            relPath: "todos.md",
            homeDir: snapRoot,
            ownedTokensForNote: () => [Bun.CryptoHasher.hash("sha256", legacyLine1, "hex")],
            onOwnershipUpdate: () => {
              throw new Error("DB write failed");
            },
          },
        },
      ),
    ).toThrow("DB write failed");
    const snapDir = join(snapRoot, PA_DIR, "history", "pre-adoption");
    expect(existsSync(snapDir)).toBe(true);

    // 4. Cross-file ID inventory (existingIds) deduplicates a copied ID in a sibling list.
    const siblingAdopted = adoptTodosText("- [ ] Copied <!-- pa id=abcd1234 -->\n", { existingIds: new Set(["abcd1234"]) });
    expect(siblingAdopted.changed).toBe(true);
    expect(parseTodoLines(siblingAdopted.content).tasks[0]?.marker?.id).not.toBe("abcd1234");

    // 5. Wish overlapping spans (**🔁 🔁**), nested emphasis peel (***🔁* still broken**), and NBSP after opener.
    expect(applyWishEdit("- ✅ Fix. **🔁 🔁**\n", { type: "set", line: 1, textMd: "Fix. **🔁 🔁**", status: "done" })).toBe("- ✅ Fix.\n");
    expect(applyWishEdit("- ✅ Fix. ***🔁* still broken**\n", { type: "set", line: 1, textMd: "Fix. ***🔁* still broken**", status: "done" })).toBe("- ✅ Fix. **still broken**\n");
    expect(applyWishEdit("- ✅ Fix. **🔁\u00A0still broken**\n", { type: "set", line: 1, textMd: "Fix. **🔁\u00A0still broken**", status: "done" })).toBe("- ✅ Fix. **still broken**\n");
  }, 15_000);

  test("R15 regressions: target switch todosPath guard, AST emphasis opener-pair safety, sibling legacy pending isolation", async () => {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const { readNoteOwnedTodoTokens } = require("../src/ingest/openwhispr/watcher") as typeof import("../src/ingest/openwhispr/watcher");

    // 1. Switching todo_target to new.md with a copied task does not delete the copy in new.md.
    const root = tempDir("pa-c2-r15-");
    const projectRoot = join(root, "proj");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, "init", "-q");
    const oldPath = join(projectRoot, "old.md");
    const newPath = join(projectRoot, "new.md");
    const copiedRow = "- [ ] Ship <!-- pa id=cccc3333 n=1 -->\n";
    writeFileSync(oldPath, copiedRow);
    writeFileSync(newPath, copiedRow);
    const oldTok = `id:cccc3333:${todoOwnershipHash(copiedRow)}`;
    const route = ProjectRouteSchema.parse({
      id: "proj",
      name: "Proj",
      root_path: projectRoot,
      todos_path: "new.md",
      timeline_path: "timeline.md",
      notes_dir: ".personal-assistant/notes",
      raw_transcripts_dir: ".personal-assistant/raw",
    });
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    const classification: MeetingClassification = {
      project_id: "proj",
      confidence: 0.99,
      slug: "proj",
      reason: "test",
      one_line_summary: "Sync",
      participants: ["Anton"],
      suggested_new_folder_slug: "proj",
      candidate_project_ids: ["proj"],
    };
    await synthesizeMeeting({
      note: sampleNote(1, "Switch target"),
      route,
      classification,
      config,
      ownership: { raw: "r", note: "n", todos: [oldTok], todosPath: oldPath, projectId: "proj", projectRoot, timeline: null },
      complete: fakeComplete({ summary_md: "Drop", todo_adds: [], todo_completes: [], timeline_entries: [] }),
      backupDir: join(root, "backups"),
      homeDir: root,
      isFileAllowed: () => true,
      stillCurrent: () => true,
      replay: { load: () => undefined, save: () => {} },
    });
    expect(readFileSync(newPath, "utf8")).toBe(copiedRow);

    // 2. Legacy ReplayEntry without pendingTodosPath is NOT exposed to sibling adoption (isTodoTarget: false).
    const db = new Database(":memory:");
    db.run("CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.run("CREATE TABLE triage_items (id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, status TEXT NOT NULL, ownership_json TEXT)");
    db.run("INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, 1)", [
      "openwhispr_synthesis:5",
      JSON.stringify({ sha: "s", routeId: "proj", output: { summary_md: "s", todo_adds: [], todo_completes: [], timeline_entries: [] }, pendingTodos: ["tok5"] }),
    ]);
    expect(readNoteOwnedTodoTokens(db, 5, { projectId: "proj", projectRoot, absPath: join(projectRoot, "sib.md"), isTodoTarget: false })).toBeUndefined();
    db.close();

    // 3. AST emphasis peeling never pairs two openers (**🔁 *still***, **🔁 *🔁* still broken**).
    expect(applyWishEdit("- ✅ Fix. **🔁 *still***\n", { type: "set", line: 1, textMd: "Fix. **🔁 *still***", status: "done" })).toBe("- ✅ Fix. ***still***\n");
    expect(applyWishEdit("- ✅ Fix. **🔁 *🔁* still broken**\n", { type: "set", line: 1, textMd: "Fix. **🔁 *🔁* still broken**", status: "done" })).toBe("- ✅ Fix. **still broken**\n");
    expect(applyWishEdit("- ✅ Fix. __🔁 _still___\n", { type: "set", line: 1, textMd: "Fix. __🔁 _still___", status: "done" })).toBe("- ✅ Fix. ___still___\n");
  }, 15_000);

  test("R16 regressions: unmodified crash-replay retains row, historical alias scoped lookup, skipped target switch preserves ownership, nested multi-🔁 emphasis", async () => {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const { applyNoteOwnershipUpdates, readNoteOwnedTodoTokens } = require("../src/ingest/openwhispr/watcher") as typeof import("../src/ingest/openwhispr/watcher");

    // 1. Unmodified crash-replay with pendingAdds retains the newly added row and its ownership (never deletes it).
    const firstRow = "- [ ] Send agenda <!-- pa id=e3689895 n=1 -->\n";
    const firstTok = `id:e3689895:${todoOwnershipHash(firstRow)}`;
    const replayedUnmod = applySynthesis(
      firstRow,
      "",
      1,
      { summary_md: "Sync", todo_adds: ["Send agenda"], todo_completes: [], timeline_entries: [] },
      { ownershipTodos: [firstTok], pendingAddIds: { "send agenda": "e3689895" } },
    );
    expect(replayedUnmod.todos).toBe(firstRow);
    expect(replayedUnmod.ownedTodos).toEqual([firstTok]);

    // 2. Historical project alias resolves in readNoteOwnedTodoTokens & applyNoteOwnershipUpdates.
    const db = new Database(":memory:");
    db.run("CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.run("CREATE TABLE note_sync_state (note_id INTEGER PRIMARY KEY, routed_project_id TEXT, routed_root TEXT)");
    db.run("CREATE TABLE triage_items (id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, status TEXT NOT NULL, ownership_json TEXT)");
    db.run("CREATE TABLE project_alias (id TEXT NOT NULL, project_id TEXT NOT NULL, root TEXT NOT NULL)");
    db.run("INSERT INTO project_alias (id, project_id, root) VALUES ('old-alpha', 'alpha', '/tmp/a')");
    db.run("INSERT INTO note_sync_state (note_id, routed_project_id, routed_root) VALUES (1, 'old-alpha', '/tmp/a')");
    db.run("INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, 1)", [
      "openwhispr_ownership:1",
      JSON.stringify({ raw: "r", note: "n", todos: ["tokOld"], todosPath: "/tmp/a/todos.md", timeline: null }),
    ]);
    const scopeNew = { projectId: "alpha", projectRoot: "/tmp/a", absPath: "/tmp/a/todos.md", isTodoTarget: true };
    expect(readNoteOwnedTodoTokens(db, 1, scopeNew)).toEqual(["tokOld"]);
    applyNoteOwnershipUpdates(db, [{ noteId: 1, revoke: ["tokOld"], replace: [] }], () => 2, scopeNew);
    expect(readNoteOwnedTodoTokens(db, 1, scopeNew)).toEqual([]);
    db.close();

    // 3. Nested multiple 🔁 inside emphasis strips cleanly in sequential AST passes without stray asterisks.
    for (const md of [
      "- ✅ Fix. **🔁 *🔁***\n",
      "- ✅ Fix. ***🔁* *🔁***\n",
      "- ✅ Fix. **🔁 _🔁_**\n",
      "- ✅ Fix. ***🔁* 🔁**\n",
    ]) {
      const wish = parseWishes(md).sections[0]!.wishes[0]!;
      expect(applyWishEdit(md, { type: "set", line: 1, textMd: wish.textMd, status: "done" })).toBe("- ✅ Fix.\n");
    }
  });

  test("R17 regressions: multi-move project_alias, removeMeetingFiles uses ownership.todosPath, contiguous wsChars across ** with entities", async () => {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const { readNoteOwnedTodoTokens } = require("../src/ingest/openwhispr/watcher") as typeof import("../src/ingest/openwhispr/watcher");

    // 1. Multi-move project_alias matches second historical root (not just first .get() row).
    const db = new Database(":memory:");
    db.run("CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.run("CREATE TABLE note_sync_state (note_id INTEGER PRIMARY KEY, routed_project_id TEXT, routed_root TEXT)");
    db.run("CREATE TABLE triage_items (id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, status TEXT NOT NULL, ownership_json TEXT)");
    db.run("CREATE TABLE project_alias (id TEXT NOT NULL, project_id TEXT NOT NULL, root TEXT NOT NULL)");
    db.run("INSERT INTO project_alias (id, project_id, root) VALUES ('alpha', 'alpha', '/tmp/r1')");
    db.run("INSERT INTO project_alias (id, project_id, root) VALUES ('alpha', 'alpha', '/tmp/r2')");
    db.run("INSERT INTO note_sync_state (note_id, routed_project_id, routed_root) VALUES (1, 'alpha', '/tmp/r2')");
    db.run("INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, 1)", [
      "openwhispr_ownership:1",
      JSON.stringify({ raw: "r", note: "n", todos: ["tokR2"], todosPath: "/tmp/r3/todos.md", timeline: null }),
    ]);
    expect(readNoteOwnedTodoTokens(db, 1, { projectId: "alpha", projectRoot: "/tmp/r3", absPath: "/tmp/r3/todos.md", isTodoTarget: true })).toEqual(["tokR2"]);
    db.close();

    // 2. removeMeetingFiles cleans up ownership.todosPath even when route.todos_path points at a different file.
    const root = tempDir("pa-c2-r17-");
    const projectRoot = join(root, "proj");
    mkdirSync(projectRoot, { recursive: true });
    runGit(projectRoot, "init", "-q");
    const oldPath = join(projectRoot, "old.md");
    const newPath = join(projectRoot, "new.md");
    const ownedLine = "- [ ] Cleanup me <!-- pa id=cln11111 n=5 -->\n";
    writeFileSync(oldPath, `${ownedLine}- [ ] Keep human\n`);
    writeFileSync(newPath, "- [ ] Other file\n");
    const route = ProjectRouteSchema.parse({
      id: "proj",
      name: "Proj",
      root_path: projectRoot,
      todos_path: "new.md",
      timeline_path: "timeline.md",
      notes_dir: ".personal-assistant/notes",
      raw_transcripts_dir: ".personal-assistant/raw",
    });
    const config = ConfigSchema.parse({ version: 1, roots: { privat: root, projects: root } });
    removeMeetingFiles({
      noteId: 5,
      route,
      root: projectRoot,
      config,
      ownership: { raw: "r", note: "n", todos: [`id:cln11111:${todoOwnershipHash(ownedLine)}`], todosPath: oldPath, timeline: null },
      homeDir: root,
      keepPaths: [],
      isFileAllowed: () => true,
    });
    expect(readFileSync(oldPath, "utf8")).toBe("- [ ] Keep human\n");
    expect(readFileSync(newPath, "utf8")).toBe("- [ ] Other file\n");

    // 3. Contiguous wsChars across emphasis boundaries preserves ** when HTML entities supply whitespace.
    expect(applyWishEdit("- ✅ Fix. **Text&#32;** 🔁\n", { type: "set", line: 1, textMd: "Fix. **Text&#32;** 🔁", status: "done" })).toBe("- ✅ Fix. **Text&#32;**\n");
    expect(applyWishEdit("- ✅ Fix. **&nbsp;🔁 still**\n", { type: "set", line: 1, textMd: "Fix. **&nbsp;🔁 still**", status: "done" })).toBe("- ✅ Fix. **still**\n");
    expect(applyWishEdit("- ✅ Fix. **&nbsp;🔁**\n", { type: "set", line: 1, textMd: "Fix. **&nbsp;🔁**", status: "done" })).toBe("- ✅ Fix.\n");
  });
});
