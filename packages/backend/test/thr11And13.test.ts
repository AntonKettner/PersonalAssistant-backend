import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TodosResponseSchema } from "@pa/shared";
import { stringify } from "yaml";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createChatWishes, type ChatWishesResponse } from "../src/automations/chatWishes";
import { applyWishEdit } from "../src/automations/wishesEdit";
import { computeDerivedWishStatus, computeEffectiveWishStatus, parseWishes } from "../src/automations/wishesMarkdown";
import { ActivityResponseSchema, ActivityUndoResponseSchema, decodeActivityCursor } from "../src/core/activityApi";
import { getIndexedItem, indexLogEvents, syncProjectLogToIndex } from "../src/core/activityIndex";
import { appendLogEvents, type ActivityEvent, type SourceRef } from "../src/core/activityLog";
import {
  buildMeetingExtractionPrompt,
  ExtractedMeetingItemSchema,
  validateAndConvertMeetingExtraction,
} from "../src/core/extractMeetings";
import {
  buildThreadExtractionPrompt,
  ExtractedThreadItemSchema,
  validateAndConvertThreadExtraction,
} from "../src/core/extractThreads";
import { formatPaMarker, parseTrailingMarker } from "../src/core/markers";
import { createProviderRunner } from "../src/core/providers";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { applyItemsToTodoFile, applyItemsToWishFile } from "../src/core/writer";
import { createOpenWhisprReader } from "../src/ingest/openwhispr/db";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { adoptTodosText } from "../src/todos/adopt";
import { parseTodoLines } from "../src/todos/parser";
import { parseTodos, todoItemRevision, todosRevision } from "../src/todos/todos";
import { applyTodoEdit, listsAsEdited, TodoEditError, writeTodoEdit } from "../src/todos/todosEdit";
import { createVoiceDispatcher } from "../src/voice/dispatch";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return realpathSync(dir);
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function runGit(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
}

describe("THR-11: markers, 3-status to-dos & wishes, notes, rollup, and extraction", () => {
  test("markers parse and serialize w= and cov= tokens while preserving id=, n=, t=, and unknown tokens losslessly", () => {
    const line = "Build dark mode <!-- pa id=abcd1234 n=42 w=w1111,w2222 cov=partial t=thr99 foo=bar -->";
    const parsed = parseTrailingMarker(line);
    expect(parsed.text).toBe("Build dark mode");
    expect(parsed.marker).toEqual({
      id: "abcd1234",
      noteId: 42,
      wishIds: ["w1111", "w2222"],
      wishCoverage: "partial",
      extraTokens: ["t=thr99", "foo=bar"],
      legacy: false,
      raw: "<!-- pa id=abcd1234 n=42 w=w1111,w2222 cov=partial t=thr99 foo=bar -->",
    });

    const formatted = formatPaMarker("abcd1234", {
      noteId: 42,
      wishIds: ["w1111", "w2222", "w1111"],
      wishCoverage: "partial",
      extraTokens: ["t=thr99", "foo=bar"],
    });
    expect(formatted).toBe("<!-- pa id=abcd1234 n=42 w=w1111,w2222 cov=partial t=thr99 foo=bar -->");

    // Full coverage parses cleanly and serializes compactly; empty wishIds drops w= and cov=.
    const fullParsed = parseTrailingMarker("Ship it <!-- pa id=abcd1234 w=w1111 cov=full -->");
    expect(fullParsed.marker?.wishIds).toEqual(["w1111"]);
    expect(fullParsed.marker?.wishCoverage).toBe("full");
    expect(formatPaMarker("abcd1234", { wishIds: ["w1111"], wishCoverage: "full" })).toBe("<!-- pa id=abcd1234 w=w1111 -->");
    expect(formatPaMarker("abcd1234", { wishIds: [], wishCoverage: "partial", extraTokens: ["t=keep"] })).toBe(
      "<!-- pa id=abcd1234 t=keep -->",
    );

    // Invalid tokens and HTML-comment injection are rejected.
    for (const bad of [
      "Task <!-- pa id=abcd1234 cov=half -->",
      "Task <!-- pa id=abcd1234 w=w1--bad -->",
      "Task <!-- pa id=ab w=w1 -->",
      "Task <!-- pa id=abcd1234 w=w1 w=w2 -->",
    ]) {
      expect(parseTrailingMarker(bad).marker).toBeNull();
    }

    // Adoption deduplication preserves wishIds, wishCoverage, noteId, and extraTokens.
    const dupDoc = [
      "- [ ] First <!-- pa id=dup11111 n=7 w=wish1,wish2 cov=partial t=abc -->",
      "- [ ] Second <!-- pa id=dup11111 n=8 w=wish3 cov=partial t=xyz -->",
      "",
    ].join("\n");
    const adopted = adoptTodosText(dupDoc);
    expect(adopted.deduplicated).toBe(1);
    const after = parseTodoLines(adopted.content).tasks;
    expect(after[1]?.marker?.id).not.toBe("dup11111");
    expect(after[1]?.marker?.noteId).toBe(8);
    expect(after[1]?.marker?.wishIds).toEqual(["wish3"]);
    expect(after[1]?.marker?.wishCoverage).toBe("partial");
    expect(after[1]?.marker?.extraTokens).toEqual(["t=xyz"]);
  });

  test("to-do parser and editor handle 3 statuses, direct Note sub-bullets, linking/unlinking, and byte-identical untouched lines", () => {
    const source = [
      "# Tasks",
      "",
      "- [ ] Open task <!-- pa id=t1111111 t=keep -->",
      "  - Note: Initial note",
      "- [/] Partly done task <!-- pa id=t2222222 w=w1111 cov=partial -->",
      "  - [ ] Nested subtask <!-- pa id=t3333333 -->",
      "    - Note: Child note only",
      "- [x] Done task",
      "```md",
      "- [/] Not a task",
      "  - Note: Not a note",
      "```",
      "",
    ].join("\n");

    const parsed = parseTodos(source, () => null);
    expect(parsed).toEqual([
      {
        id: "t1111111", line: 3, text: "Open task", status: "open", done: false,
        note: "Initial note", linkedWishIds: [], wishCoverage: "full", source: null,
      },
      {
        id: "t2222222", line: 5, text: "Partly done task", status: "partly", done: false,
        note: null, linkedWishIds: ["w1111"], wishCoverage: "partial", source: null,
      },
      {
        id: "t3333333", line: 6, text: "Nested subtask", status: "open", done: false,
        note: "Child note only", linkedWishIds: [], wishCoverage: "full", source: null,
      },
      {
        id: "8:Done task", line: 8, text: "Done task", status: "done", done: true,
        note: null, linkedWishIds: [], wishCoverage: "full", source: null,
      },
    ]);

    // Update status to partly, link wishes, update note; keep t=keep and untouched lines byte-identical.
    const step1 = applyTodoEdit(source, {
      type: "set",
      line: 3,
      current: "Open task",
      status: "partly",
      note: "Updated note",
      linkedWishIds: ["w1111", "w2222"],
      wishCoverage: "partial",
    });
    expect(listsAsEdited(source, step1, {
      type: "set", line: 3, current: "Open task", status: "partly",
      note: "Updated note", linkedWishIds: ["w1111", "w2222"], wishCoverage: "partial",
    })).toBe(true);
    const lines1 = step1.split("\n");
    expect(lines1[2]).toBe("- [/] Open task <!-- pa id=t1111111 w=w1111,w2222 cov=partial t=keep -->");
    expect(lines1[3]).toBe("  - Note: Updated note");
    expect(lines1.slice(4)).toEqual(source.split("\n").slice(4));

    // Clear note and unlink all wishes; t=keep survives and note line is removed cleanly.
    const step2 = applyTodoEdit(step1, {
      type: "set",
      line: 3,
      current: "Open task",
      note: null,
      linkedWishIds: [],
    });
    expect(step2.split("\n")[2]).toBe("- [/] Open task <!-- pa id=t1111111 t=keep -->");
    expect(step2).not.toContain("Updated note");

    // Add a new task with status=partly, note, linkedWishIds, and partial coverage.
    const step3 = applyTodoEdit(step2, {
      type: "add",
      text: "New linked task",
      status: "partly",
      note: "Needs verification",
      linkedWishIds: ["w9999"],
      wishCoverage: "partial",
    });
    const added = parseTodos(step3, () => null).at(-1)!;
    expect(added.text).toBe("New linked task");
    expect(added.status).toBe("partly");
    expect(added.done).toBe(false);
    expect(added.note).toBe("Needs verification");
    expect(added.linkedWishIds).toEqual(["w9999"]);
    expect(added.wishCoverage).toBe("partial");
    expect(added.id).toMatch(/^[0-9a-f]{8}$/);

    // Reject HTML comment injection in note.
    expect(() => applyTodoEdit(source, { type: "set", line: 3, current: "Open task", note: "Bad <!-- pa id=x -->" })).toThrow(TodoEditError);

    // Per-item revision changes on status, note, and wish-link mutations.
    const revOpen = todoItemRevision("/p/todos.md", "t1111111", "open", "Task", null, [], "full");
    const revPartly = todoItemRevision("/p/todos.md", "t1111111", "partly", "Task", null, [], "full");
    const revNoted = todoItemRevision("/p/todos.md", "t1111111", "open", "Task", "hi", [], "full");
    const revLinked = todoItemRevision("/p/todos.md", "t1111111", "open", "Task", null, ["w1"], "partial");
    expect(new Set([revOpen, revPartly, revNoted, revLinked]).size).toBe(4);
  });

  test("writeTodoEdit stamps fresh ID when linking an unmarked task and catches stale per-item revision", () => {
    const root = tempDir("pa-thr11-edit-");
    const file = join(root, "todos.md");
    const initial = "- [ ] Unmarked task\n- [ ] Other <!-- pa id=t9999999 -->\n";
    writeFileSync(file, initial);
    const rev = todosRevision(file, initial);
    const res = writeTodoEdit(
      file,
      file,
      rev,
      { type: "set", line: 1, current: "Unmarked task", status: "partly", note: "Blocked on API", linkedWishIds: ["w1234"], wishCoverage: "partial" },
      () => {},
    );
    expect(res).toBe("ok");
    const items = parseTodos(readFileSync(file, "utf8"), () => null);
    expect(items[0]).toMatchObject({
      text: "Unmarked task",
      status: "partly",
      done: false,
      note: "Blocked on API",
      linkedWishIds: ["w1234"],
      wishCoverage: "partial",
    });
    expect(items[0]!.id).toMatch(/^[0-9a-f]{8}$/);

    // Stale item revision after note changed refuses edit.
    const staleRev = todoItemRevision(file, items[0]!.id, "partly", "Unmarked task", "Old note", ["w1234"], "partial");
    expect(writeTodoEdit(file, file, staleRev, { type: "set", line: 1, current: "Unmarked task", status: "done" }, () => {})).toBe("stale");
  });

  test("wishes parse 3 statuses (mapping legacy reopened to open), GFM checkboxes, and Note sub-bullets excluded from detailMd", () => {
    const md = [
      "## Core",
      "",
      "- 🔁 Legacy reopened wish <!-- pa id=w1111111 -->",
      "  - Note: Needs follow-up",
      "  - Change: backend",
      "  - Extra detail bullet",
      "- ✅ Done then reopened 🔁 <!-- pa id=w2222222 -->",
      "- [/] GFM partly wish <!-- pa id=w3333333 -->",
      "- [x] GFM done wish <!-- pa id=w4444444 -->",
      "",
    ].join("\n");
    const model = parseWishes(md);
    expect(model.counts).toEqual({ open: 2, partly: 1, done: 1, parked: 0, none: 0 });
    expect(model.sections[0]?.wishes).toMatchObject([
      { id: "w1111111", status: "open", effectiveStatus: "open", derivedStatus: null, note: "Needs follow-up", detailMd: "- Extra detail bullet", review: { change: "backend", council: null } },
      { id: "w2222222", status: "open", effectiveStatus: "open", note: null },
      { id: "w3333333", status: "partly", effectiveStatus: "partly", note: null },
      { id: "w4444444", status: "done", effectiveStatus: "done", note: null },
    ]);

    // Editing only note leaves headline byte-identical; clearing note removes only the Note line.
    const updatedNote = applyWishEdit(md, { type: "set", line: 3, textMd: "Legacy reopened wish", note: "Updated wish note" });
    expect(updatedNote.split("\n")[2]).toBe("- 🔁 Legacy reopened wish <!-- pa id=w1111111 -->");
    expect(updatedNote.split("\n")[3]).toBe("  - Note: Updated wish note");
    const clearedNote = applyWishEdit(updatedNote, { type: "set", line: 3, textMd: "Legacy reopened wish", note: null });
    expect(clearedNote).not.toContain("Updated wish note");
    expect(clearedNote).toContain("  - Extra detail bullet");

    // GFM wish keeps GFM marker style on status update; legacy reopened status maps to open.
    const gfmDone = applyWishEdit(md, { type: "set", line: 8, textMd: "GFM partly wish", status: "done", note: "Shipped" });
    expect(gfmDone).toContain("- [x] GFM partly wish <!-- pa id=w3333333 -->\n  - Note: Shipped\n");
    const addedWithLegacyStatus = applyWishEdit(md, { type: "add", sectionLine: 1, status: "reopened", text: "Back to open", note: "Check logs" });
    expect(addedWithLegacyStatus).toContain("- ⬜ Back to open\n  - Note: Check logs\n");
  });

  test("derived and effective wish status rollup math covers all coverage and override combinations", () => {
    expect(computeDerivedWishStatus([])).toBeNull();
    expect(computeDerivedWishStatus([{ status: "open", coverage: "full" }])).toBe("open");
    expect(computeDerivedWishStatus([{ status: "open", coverage: "partial" }])).toBe("open");
    expect(computeDerivedWishStatus([{ status: "partly", coverage: "full" }])).toBe("partly");
    expect(computeDerivedWishStatus([{ status: "done", coverage: "full" }, { status: "open", coverage: "full" }])).toBe("partly");
    expect(computeDerivedWishStatus([{ status: "done", coverage: "partial" }])).toBe("partly");
    expect(computeDerivedWishStatus([{ status: "done", coverage: "full" }, { status: "done", coverage: "partial" }])).toBe("partly");
    expect(computeDerivedWishStatus([{ status: "done", coverage: "full" }, { status: "done", coverage: "full" }])).toBe("done");

    // Precedence for effectiveStatus.
    expect(computeEffectiveWishStatus("open", null)).toBe("open");
    expect(computeEffectiveWishStatus("partly", null)).toBe("partly");
    expect(computeEffectiveWishStatus("none", null)).toBe("open");
    expect(computeEffectiveWishStatus("open", "done", false)).toBe("done");
    expect(computeEffectiveWishStatus("open", "partly", false)).toBe("partly");
    expect(computeEffectiveWishStatus("done", "open", false)).toBe("done");
    expect(computeEffectiveWishStatus("open", "done", true)).toBe("open");
    expect(computeEffectiveWishStatus("partly", "done", true)).toBe("partly");
  });

  test("thread and meeting extraction schemas forbid reopened and resolve valid wish_ids + coverage into PA markers", () => {
    const db = openState(tempDir("pa-thr11-ext-db-"));
    const root = tempDir("pa-thr11-ext-proj-");
    mkdirSync(join(root, ".chat-wishes"), { recursive: true });
    mkdirSync(join(root, ".todos"), { recursive: true });
    writeFileSync(join(root, ".chat-wishes/wishes.md"), "## Core\n\n- ⬜ Add keyboard shortcuts <!-- pa id=w1111111 -->\n");
    writeFileSync(join(root, ".todos/README.md"), "# Todos\n\n");

    // Reopened is rejected by both extraction schemas.
    expect(ExtractedThreadItemSchema.safeParse({
      kind: "wish.status", entryId: "e1", quote: "reopen it", ref: null, id: "w1111111", file: null,
      heading: null, text: null, status: "reopened", requester: null, owner: null, due: null, waiting_for_user: null, wish_ids: null, coverage: null,
    }).success).toBe(false);
    expect(ExtractedMeetingItemSchema.safeParse({
      kind: "wish.status", quote: "reopen it", ref: null, id: "w1111111", file: null, heading: null, text: null,
      status: "reopened", requester: null, owner: null, due: null, responsibility: null, timing: null,
      waiting_for_user: null, category: null, wish_ids: null, coverage: null, date: null, event: null,
    }).success).toBe(false);

    const lookup = {
      wishesRelPath: ".chat-wishes/wishes.md",
      wishesWritable: true,
      todoTargetRelPath: ".todos/README.md",
      todoTargetWritable: true,
      timelineRelPath: ".meetings/timeline.md",
      timelineWritable: true,
      writableTodoFiles: new Set([".todos/README.md"]),
      wishStatusById: new Map<string, "open" | "partly" | "done">([["w1111111", "open"]]),
      todoDoneById: new Map<string, boolean>(),
      fileById: new Map<string, string>([["w1111111", ".chat-wishes/wishes.md"]]),
      setAsideTitles: new Set<string>(),
    };

    const threadPrompt = buildThreadExtractionPrompt("digest", [{
      v: 1, entryId: "e1", kind: "user", threadId: "t1", title: "Shortcuts", link: null,
      occurredAt: "2026-12-08T10:00:00Z", text: "Let's wire arrow keys and also add dark theme.",
    }]);
    expect(threadPrompt).toContain("wish_ids");
    expect(threadPrompt).toContain("coverage");

    const threadValidated = validateAndConvertThreadExtraction({
      db,
      projectId: "alpha",
      entries: [{
        v: 1, entryId: "e1", kind: "user", threadId: "t1", title: "Shortcuts", link: null,
        occurredAt: "2026-12-08T10:00:00Z", text: "Let's wire arrow keys and also add dark theme.",
      }],
      extraction: {
        items: [
          {
            kind: "wish.add", entryId: "e1", quote: "add dark theme", ref: "n1", id: null, file: null,
            heading: "Core", text: "Add dark theme", status: "open", requester: "user", owner: null, due: null,
            waiting_for_user: null, wish_ids: null, coverage: null, category: null,
          },
          {
            kind: "todo.add", entryId: "e1", quote: "wire arrow keys", ref: null, id: null, file: null,
            heading: null, text: "Wire arrow keys", status: null, requester: null, owner: null, due: null,
            waiting_for_user: null, wish_ids: ["w1111111", "n1", "hallucinated"], coverage: "partial", category: null,
          },
        ],
      },
      lookup,
      knownIds: new Set(["w1111111"]),
      nextId: (() => {
        let i = 0;
        return () => ["w2222222", "t3333333"][i++]!;
      })(),
    });
    const threadTodo = threadValidated.batches[0]?.items.find((i) => i.kind === "todo.add");
    expect(threadTodo).toMatchObject({ id: "t3333333", wishIds: ["w1111111", "w2222222"], wishCoverage: "partial" });

    // Pure writer serializes wishIds + wishCoverage cleanly into the marker.
    const writtenTodo = applyItemsToTodoFile("# Todos\n\n", threadTodo ? [threadTodo] : []);
    expect(writtenTodo.content).toContain("- [ ] Wire arrow keys <!-- pa id=t3333333 w=w1111111,w2222222 cov=partial -->");

    // Meeting extraction resolves wish_ids + coverage and prompt documents linking.
    const meetingPrompt = buildMeetingExtractionPrompt({
      digestText: "digest",
      transcriptMarkdown: "We will implement keyboard nav for the shortcut wish.",
      meetingDate: "2026-12-08",
    });
    expect(meetingPrompt).toContain("wish_ids");
    expect(meetingPrompt).toContain("coverage");

    const meetingValidated = validateAndConvertMeetingExtraction({
      db,
      projectId: "alpha",
      noteId: 99,
      occurredAt: "2026-12-08T11:00:00Z",
      meetingDate: "2026-12-08",
      transcriptBody: "We will implement keyboard nav for the shortcut wish.",
      extraction: {
        summary_md: "Discussed keyboard navigation.",
        items: [{
          kind: "todo.add", quote: "implement keyboard nav", ref: null, id: null, file: null, heading: null,
          text: "Implement keyboard nav", status: null, requester: null, owner: null, due: null,
          responsibility: "mine", timing: null, waiting_for_user: null, category: null, wish_ids: ["w1111111", "missing"], coverage: "full", date: null, event: null,
        }],
      },
      lookup,
      knownIds: new Set(["w1111111"]),
      nextId: () => "t4444444",
    });
    expect(meetingValidated.items[0]).toMatchObject({ id: "t4444444", wishIds: ["w1111111"], wishCoverage: "full" });
    const meetingTodoFile = applyItemsToTodoFile("# Todos\n\n", meetingValidated.items, {
      source: { kind: "meeting", noteId: 99, occurredAt: "2026-12-08T11:00:00Z" },
    });
    expect(meetingTodoFile.content).toContain("- [ ] Implement keyboard nav <!-- pa id=t4444444 n=99 w=w1111111 -->");

    // Pure wish writer normalizes legacy reopened to open and protects wishes with notes from removal.
    const wishWithNote = "## Core\n\n- ⬜ Keep me <!-- pa id=w5555555 -->\n  - Note: User note\n";
    const removeAttempt = applyItemsToWishFile(wishWithNote, [], {
      removeIds: [{ itemId: "w5555555", expectedText: "Keep me", expectedStatus: "open" }],
    });
    expect(removeAttempt.removedIds).toEqual([]);
    expect(removeAttempt.skippedRemoveIds).toEqual(["w5555555"]);
    const addLegacy = applyItemsToWishFile("## Core\n\n", [{
      id: "w6666666", kind: "wish.add", file: ".chat-wishes/wishes.md", heading: "Core", text: "Normalized", status: "reopened",
    }]);
    expect(addLegacy.content).toContain("- ⬜ Normalized <!-- pa id=w6666666 -->");
    expect(addLegacy.content).not.toContain("🔁");
    db.close();
  });
});

describe("THR-11 & THR-13: end-to-end API routes, sub-project rollup, cursor sync, pagination & multi-project filters", () => {
  function makeFullApiEnv(prefix: string) {
    const root = tempDir(prefix);
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const privat = join(root, "Privat");
    const projects = join(root, "Projects");
    const parentDir = join(privat, "suite");
    const childDir = join(parentDir, "subapp");
    const otherDir = join(projects, "gamma");
    for (const dir of [
      configDir, stateDir, join(stateDir, "inbox"),
      join(parentDir, ".todos"), join(parentDir, ".chat-wishes"), join(parentDir, ".meetings"),
      join(childDir, ".todos"), join(childDir, ".chat-wishes"), join(childDir, ".meetings"),
      join(otherDir, ".todos"), join(otherDir, ".chat-wishes"), join(otherDir, ".meetings"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const repo of [parentDir, childDir, otherDir]) runGit(repo, "init", "-q");

    writeFileSync(join(configDir, "config.yaml"), stringify({
      version: 1,
      roots: { privat, projects },
      openwhispr: { db_path: join(root, "no-openwhispr.db") },
    }));
    writeFileSync(join(configDir, "routes.yaml"), stringify({
      version: 1,
      routes: [
        { id: "suite", name: "Suite", root_path: parentDir },
        { id: "subapp", name: "Sub App", root_path: childDir },
        { id: "gamma", name: "Gamma", root_path: otherDir },
      ],
    }));

    writeFileSync(
      join(parentDir, ".chat-wishes/wishes.md"),
      "# Chat wishes\n\n## Features\n\n- ⬜ Unified search <!-- pa id=w-search -->\n- ⬜ Standalone wish <!-- pa id=w-solo -->\n",
    );
    writeFileSync(
      join(parentDir, ".todos/README.md"),
      "# Todos\n\n- [x] Build search index <!-- pa id=t-parent w=w-search cov=full -->\n  - Note: Benchmarked\n",
    );
    writeFileSync(
      join(childDir, ".todos/README.md"),
      "# Todos\n\n- [/] Wire search UI <!-- pa id=t-child w=w-search cov=full -->\n  - Note: Needs keyboard nav\n",
    );
    writeFileSync(join(otherDir, ".todos/README.md"), "# Todos\n\n- [ ] Gamma task <!-- pa id=t-gamma -->\n");
    writeFileSync(join(otherDir, ".chat-wishes/wishes.md"), "# Chat wishes\n\n## Core\n\n- 🔁 Legacy gamma wish <!-- pa id=w-gamma -->\n");

    const db = openState(stateDir);
    const hub = createEventHub();
    const events = { ...hub, notify: hub.notify };
    const settings = loadSettings({ configDir, stateDir, homeDir: root }, () => {}, events.notify);
    const providers = createProviderRunner({ db, config: () => settings.get().config });
    const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => settings.get().routes.routes });
    const watcher = createOpenWhisprWatcher({
      db, settings, read, providers, stateDir, homeDir: root, notify: events.notify, micInUse: async () => [],
    });
    watcher.registry.list(true);
    const secrets = createSecretsStore({ PA_TEST_MODE: "1" });
    const dispatcher = createVoiceDispatcher({
      socketPath: join(stateDir, "pa.sock"), settings: settings.get, secrets: secrets.get,
      paBin: () => null, resolveCli: () => null, notify: events.notify, homeDir: root, osascript: async () => true,
    });
    const chatWishes = createChatWishes({
      db,
      registry: watcher.registry,
      writer: watcher.writer,
      allowedRoots: () => [privat, projects],
      homeDir: root,
      providers,
      t3: { listThreads: async () => [], showThread: async () => ({ thread: {}, messages: [] }) },
      config: () => settings.get().config.automations.chat_wishes,
      discover: () => ({
        ok: true,
        projects: [
          { projectId: "suite", name: "Suite", root: parentDir },
          { projectId: "subapp", name: "Sub App", root: childDir },
          { projectId: "gamma", name: "Gamma", root: otherDir },
        ],
      }),
      manual: { list: () => [], add: () => "ok", remove: () => false, admits: () => true },
    });

    const api = createApi({
      db, settings, watcher, dispatcher, secrets, events, homeDir: root,
      resolveCli: () => null, paBin: () => null, chatWishes,
    });
    const serverStub = { timeout: () => {} };
    const call = (path: string, method = "GET", body?: unknown) =>
      api(
        new Request(`http://localhost${path}`, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
        }),
        serverStub,
      );

    return { root, privat, projects, parentDir, childDir, otherDir, db, watcher, chatWishes, call };
  }

  test("a combined wish keeps parent and child links in both API directions", async () => {
    const env = makeFullApiEnv("pa-combine-");
    try {
      const suite = async () => ((await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse).projects.find(p => p.projectId === "suite")!;
      const { revision } = (await suite()).list;
      const session = "combine-session-1234";
      const root = env.parentDir;
      const save = () => env.call("/api/chat-wishes/file", "POST", { root, session, revision, text: { lines: [6, 5] } });
      expect((await save()).status).toBe(409);
      expect((await env.call("/api/chat-wishes/edit/begin", "POST", { root, session })).status).toBe(200);
      expect((await save()).status).toBe(200);
      expect((await save()).status).toBe(409);
      const wishes = (await suite()).list.sections[0]!.wishes;
      expect(wishes).toHaveLength(1);
      expect(wishes[0]?.id).toBe("w-solo");
      expect(wishes[0]?.linkedTodos).toHaveLength(2);
      const ts = new Date().toISOString();
      indexLogEvents(env.db, "subapp", [{
        v: 1, type: "applied", eventId: "coverage", ts, source: { kind: "app", occurredAt: ts },
        itemId: "t-child", file: ".todos/README.md", kind: "todo.set", relatedWishIds: ["w-search"],
        changes: [{ field: "coverage", before: "full", after: "partial" }],
      }]);
      const history = "/api/activity/history?" + new URLSearchParams({ root, kind: "wish", id: "w-solo" });
      const coverage = expect.objectContaining({ id: "coverage", kind: "wish.links", relatedTodoId: "t-child" });
      expect(await (await env.call(history)).json()).toContainEqual(coverage);
      expect(await (await env.call(history + "&includeSubprojects=false")).json()).not.toContainEqual(coverage);
      const todos = TodosResponseSchema.parse(await (await env.call("/api/todos")).json());
      for (const id of ["suite", "subapp"]) {
        expect(todos.projects.find(p => p.projectId === id)?.items[0]?.linkedWishIds).toEqual(["w-solo"]);
      }
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("wish IDs survive adoption, subsequent sheet and board writes, stale retries and deletion", async () => {
    const env = makeFullApiEnv("pa-wish-history-");
    try {
      const root = env.parentDir;
      const session = "pa-agent-" + crypto.randomUUID();
      const list = async () => ((await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse).projects.find(p => p.root === root)!.list;
      const route = "/api/chat-wishes/";
      expect((await env.call(route + "edit/begin", "POST", { root, session })).status).toBe(200);
      const revision = (await list()).revision;
      const text = readFileSync(join(root, ".chat-wishes/wishes.md"), "utf8") + "\n- ⬜ New request\n";
      const save = async (revision: string | null, text: string) => env.call(route + "file", "POST", { root, session, revision, text });
      const first = await (await save(revision, text)).json() as { text: string; revision: string };
      const added = (await list()).sections.flatMap(s => s.wishes).find(w => w.textMd === "New request")!;
      expect(first.text).toContain("New request <!-- pa id=" + added.id + " -->");
      expect((await save(revision, text)).status).toBe(409);
      const updated = first.text.replace("New request", "Updated request");
      expect((await save(first.revision, updated)).status).toBe(200);
      expect((await save((await list()).revision, updated)).status).toBe(200);
      const item = async (edit: object) => env.call(route + "items", "POST", {
        root, session, revision: (await list()).revision, edit: { line: added.line, textMd: "Updated request", ...edit },
      });
      expect((await item({ type: "set", status: "parked", note: "Waiting" })).status).toBe(200);
      expect((await item({ type: "delete" })).status).toBe(200);
      const query = new URLSearchParams({ root, kind: "wish", id: added.id });
      const history = await (await env.call(`/api/activity/history?${query}`)).json();
      expect(history).toMatchObject([
        { kind: "wish.delete", actor: "agent", text: "Updated request" },
        { kind: "wish.set", changes: [{ field: "status", before: "open", after: "parked" }, { field: "note", before: null, after: "Waiting" }] },
        { kind: "wish.set", changes: [{ field: "text", before: "New request", after: "Updated request" }] },
        { kind: "wish.add", itemId: added.id },
      ]);
      const activity = await (await env.call("/api/activity")).json() as { groups: { items: { kind: string; itemId: string }[] }[] };
      expect(activity.groups.flatMap(g => g.items).filter(i => i.itemId === added.id).map(i => i.kind)).toContain("wish.delete");
    } finally {
      env.db.close();
    }
  });

  test("GET /api/chat-wishes rolls up linked to-dos across parent + sub-project and HTTP edit routes update statuses, notes & links", async () => {
    const env = makeFullApiEnv("pa-thr11-api-");
    try {
      // 1. GET /api/todos exposes status, done, note, linkedWishIds, wishCoverage.
      const todosRes = await env.call("/api/todos");
      expect(todosRes.status).toBe(200);
      const todosBody = TodosResponseSchema.parse(await todosRes.json());
      const subappTodos = todosBody.projects.find((p) => p.projectId === "subapp")!;
      expect(subappTodos.items[0]).toMatchObject({
        id: "t-child",
        text: "Wire search UI",
        status: "partly",
        done: false,
        note: "Needs keyboard nav",
        linkedWishIds: ["w-search"],
        wishCoverage: "full",
      });

      // 2. GET /api/chat-wishes rolls up parent (done) + subapp (partly) -> derivedStatus=partly, effectiveStatus=partly.
      const wishesRes1 = await env.call("/api/chat-wishes");
      expect(wishesRes1.status).toBe(200);
      const wishes1 = (await wishesRes1.json()) as ChatWishesResponse;
      const suiteProj = wishes1.projects.find((p) => p.projectId === "suite")!;
      const searchWish1 = suiteProj.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(searchWish1.linkedTodos).toEqual([
        { id: "t-parent", text: "Build search index", status: "done", note: "Benchmarked", projectId: "suite", file: ".todos/README.md", coverage: "full" },
        { id: "t-child", text: "Wire search UI", status: "partly", note: "Needs keyboard nav", projectId: "subapp", file: ".todos/README.md", coverage: "full" },
      ]);
      expect(searchWish1.derivedStatus).toBe("partly");
      expect(searchWish1.effectiveStatus).toBe("partly");
      expect(suiteProj.list.counts).toEqual({ open: 1, partly: 1, done: 0, parked: 0, none: 0 });

      // Legacy gamma wish maps 🔁 -> open.
      const gammaProj = wishes1.projects.find((p) => p.projectId === "gamma")!;
      expect(gammaProj.list.sections[0]!.wishes[0]).toMatchObject({ id: "w-gamma", status: "open", effectiveStatus: "open", derivedStatus: null });

      // 3. Complete child to-do via POST /api/todos/items -> parent wish rolls up to done!
      const todoSession = "todos-session-1234";
      expect((await env.call("/api/todos/edit/begin", "POST", { session: todoSession })).status).toBe(200);
      const completeChild = await env.call("/api/todos/items", "POST", {
        root: env.childDir,
        session: todoSession,
        revision: subappTodos.revision!,
        file: ".todos/README.md",
        edit: { type: "set", line: 3, current: "Wire search UI", status: "done", note: "Shipped with shortcut" },
      });
      expect(completeChild.status).toBe(200);

      const wishes2 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const searchWish2 = wishes2.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(searchWish2.derivedStatus).toBe("done");
      expect(searchWish2.effectiveStatus).toBe("done");

      // 4. Mark child to-do coverage as partial -> even with all done, derivedStatus becomes partly.
      const todos2 = TodosResponseSchema.parse(await (await env.call("/api/todos")).json());
      const subappRev2 = todos2.projects.find((p) => p.projectId === "subapp")!.revision!;
      const partialRes = await env.call("/api/todos/items", "POST", {
        root: env.childDir,
        session: todoSession,
        revision: subappRev2,
        file: ".todos/README.md",
        edit: { type: "set", line: 3, current: "Wire search UI", wishCoverage: "partial" },
      });
      expect(partialRes.status).toBe(200);
      const query = new URLSearchParams({ root: env.parentDir, kind: "wish", id: "w-search" });
      const related = await (await env.call(`/api/activity/history?${query}`)).json();
      expect(related).toMatchObject([{ kind: "wish.links", relatedTodoId: "t-child", changes: [
        { field: "coverage", before: "full", after: "partial" },
      ] }]);
      expect(await (await env.call(`/api/activity/history?${query}&includeSubprojects=false`)).json()).toEqual([]);

      const wishes3 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const searchWish3 = wishes3.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(searchWish3.derivedStatus).toBe("partly");
      expect(searchWish3.effectiveStatus).toBe("partly");

      // 5. POST /api/chat-wishes/items (alias) sets wish note and manually overrides wish status to open (accepting legacy reopened -> open).
      const wishSession = "wishes-session-1234";
      expect((await env.call("/api/chat-wishes/edit/begin", "POST", { root: env.parentDir, session: wishSession })).status).toBe(200);
      const suiteRev = wishes3.projects.find((p) => p.projectId === "suite")!.list.revision;
      const setWishRes = await env.call("/api/chat-wishes/items", "POST", {
        root: env.parentDir,
        session: wishSession,
        revision: suiteRev,
        edit: { type: "set", line: 5, textMd: "Unified search", status: "reopened", note: "Needs perf pass" },
      });
      expect(setWishRes.status).toBe(200);

      const wishes4 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const searchWish4 = wishes4.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(searchWish4.status).toBe("open");
      expect(searchWish4.note).toBe("Needs perf pass");
      expect(searchWish4.derivedStatus).toBe("partly");
      // Explicit app override newer than linked to-do status changes wins.
      expect(searchWish4.effectiveStatus).toBe("open");

      // Clearing wish note via POST /api/chat-wishes/items works cleanly.
      const clearNoteRes = await env.call("/api/chat-wishes/items", "POST", {
        root: env.parentDir,
        session: wishSession,
        revision: wishes4.projects.find((p) => p.projectId === "suite")!.list.revision,
        edit: { type: "set", line: 5, textMd: "Unified search", note: null },
      });
      expect(clearNoteRes.status).toBe(200);
      const wishes5 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      expect(wishes5.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!.note).toBeNull();
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("GET /api/chat-wishes exposes each list's absolute wishes path, honouring a config.yaml override", async () => {
    const env = makeFullApiEnv("pa-thr15-path-");
    try {
      mkdirSync(join(env.otherDir, ".personal-assistant"), { recursive: true });
      mkdirSync(join(env.otherDir, "docs"), { recursive: true });
      writeFileSync(join(env.otherDir, ".personal-assistant/config.yaml"), stringify({ map: { wishes: "docs/wishes.md" } }));
      writeFileSync(join(env.otherDir, "docs/wishes.md"), "# Chat wishes\n\n## Core\n\n- ⬜ Custom wish <!-- pa id=w-custom -->\n");

      const body = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const listOf = (projectId: string) => body.projects.find((p) => p.projectId === projectId)!.list;
      expect(listOf("suite").path).toBe(join(realpathSync(env.parentDir), ".chat-wishes/wishes.md"));
      expect(listOf("gamma")).toMatchObject({ state: "ready", path: join(realpathSync(env.otherDir), "docs/wishes.md") });
      expect(JSON.stringify(listOf("gamma").sections)).toContain("Custom wish");
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  test("THR-13: cursor-based log sync skips unchanged files, paginates cleanly with default 30 limit, and filters multi-project + subprojects", async () => {
    const env = makeFullApiEnv("pa-thr13-act-");
    try {
      const allowed = [env.privat, env.projects];
      const seedStored = (projectId: string, projectRoot: string, count: number, startMinute: number, prefix: string) => {
        const events: ActivityEvent[] = [];
        for (let i = 0; i < count; i++) {
          const ts = new Date(Date.UTC(2026, 11, 1, 10, startMinute + i, 0)).toISOString();
          const storedId = `${prefix}-ev-${String(i).padStart(2, "0")}`;
          const itemId = `${prefix}-todo-${String(i).padStart(2, "0")}`;
          const source: SourceRef = { kind: "meeting", noteId: 100 + startMinute + i, title: `Meeting ${prefix}-${i}`, occurredAt: ts };
          events.push({
            v: 1, eventId: storedId, type: "stored", ts, source,
            items: [{ id: itemId, kind: "todo.add", file: ".todos/README.md", text: `Task ${prefix}-${i}`, quote: `do ${prefix}-${i}` }],
          });
          events.push({
            v: 1, eventId: `${storedId}-app`, type: "applied", ts, storedEventId: storedId, source,
            itemId, kind: "todo.add", file: ".todos/README.md", text: `Task ${prefix}-${i}`,
          });
        }
        appendLogEvents(projectRoot, projectId, allowed, events, env.root);
      };

      // Seed 20 groups in suite, 10 in subapp, 8 in gamma (38 total).
      seedStored("suite", env.parentDir, 20, 0, "s");
      seedStored("subapp", env.childDir, 10, 20, "c");
      seedStored("gamma", env.otherDir, 8, 30, "g");

      // Incremental sync reads once and records cursors; immediate second sync reads 0 events.
      const firstSync = syncProjectLogToIndex(env.db, "suite", env.parentDir, allowed, env.root);
      expect(firstSync.syncedEvents).toBe(40);
      const secondSync = syncProjectLogToIndex(env.db, "suite", env.parentDir, allowed, env.root);
      expect(secondSync.syncedEvents).toBe(0);
      const cursorRow = env.db
        .query<{ byte_offset: number }, [string]>("SELECT byte_offset FROM project_log_cursor WHERE project_id = ?")
        .get("suite");
      expect((cursorRow?.byte_offset ?? 0) > 0).toBe(true);

      const history = new URLSearchParams({ root: env.childDir, kind: "todo", id: "c-todo-00" });
      const response = await env.call(`/api/activity/history?${history}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{ id: "c-ev-00-app", title: "Meeting c-0", text: "Task c-0" }]);
      expect((await env.call("/api/activity/history?kind=todo")).status).toBe(400);

      // Default GET /api/activity returns 30 groups with hasMore=true and valid nextCursor.
      const page1Res = await env.call("/api/activity");
      expect(page1Res.status).toBe(200);
      const page1 = ActivityResponseSchema.parse(await page1Res.json());
      expect(page1.groups).toHaveLength(30);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).not.toBeNull();
      expect(decodeActivityCursor(page1.nextCursor!)).not.toBeNull();

      // Page 2 using `cursor` returns remaining 8 groups with hasMore=false, zero duplicates, strict descending order.
      const page2Res = await env.call(`/api/activity?cursor=${encodeURIComponent(page1.nextCursor!)}`);
      expect(page2Res.status).toBe(200);
      const page2 = ActivityResponseSchema.parse(await page2Res.json());
      expect(page2.groups).toHaveLength(8);
      expect(page2.hasMore).toBe(false);
      expect(page2.nextCursor).toBeNull();
      const allIds = [...page1.groups, ...page2.groups].map((g) => g.id);
      expect(new Set(allIds).size).toBe(38);

      // `before` alias works identically and limit is safely clamped (>200 -> 200, <1 -> 1).
      const smallPage1 = ActivityResponseSchema.parse(await (await env.call("/api/activity?limit=10")).json());
      expect(smallPage1.groups).toHaveLength(10);
      const smallPage2 = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?limit=10&before=${encodeURIComponent(smallPage1.nextCursor!)}`)).json(),
      );
      expect(smallPage2.groups).toHaveLength(10);
      expect(smallPage2.groups[0]!.id).not.toBe(smallPage1.groups.at(-1)!.id);

      const clampedLow = ActivityResponseSchema.parse(await (await env.call("/api/activity?limit=0")).json());
      expect(clampedLow.groups).toHaveLength(1);
      const clampedHigh = ActivityResponseSchema.parse(await (await env.call("/api/activity?limit=999")).json());
      expect(clampedHigh.groups).toHaveLength(38);

      // Invalid cursor and non-integer limit return 400 VALIDATION_ERROR.
      expect((await env.call("/api/activity?cursor=not-a-valid-cursor")).status).toBe(400);
      expect((await env.call("/api/activity?limit=abc")).status).toBe(400);

      // Parent-includes-subprojects expansion: filtering by `suite` includes both `suite` (20) and `subapp` (10) = 30.
      const suiteWithChildren = ActivityResponseSchema.parse(await (await env.call("/api/activity?projectId=suite&limit=50")).json());
      expect(suiteWithChildren.groups).toHaveLength(30);
      expect(new Set(suiteWithChildren.groups.map((g) => g.projectId))).toEqual(new Set(["suite", "subapp"]));

      // Opting out of subprojects returns strictly `suite` (20).
      const suiteOnly = ActivityResponseSchema.parse(
        await (await env.call("/api/activity?projectId=suite&includeSubprojects=false&limit=50")).json(),
      );
      expect(suiteOnly.groups).toHaveLength(20);
      expect(new Set(suiteOnly.groups.map((g) => g.projectId))).toEqual(new Set(["suite"]));

      // Repeated projectId and comma-separated projectIds.
      const multiId1 = ActivityResponseSchema.parse(
        await (await env.call("/api/activity?projectId=subapp&projectId=gamma&limit=50")).json(),
      );
      expect(multiId1.groups).toHaveLength(18);
      const multiId2 = ActivityResponseSchema.parse(
        await (await env.call("/api/activity?projectIds=subapp,gamma&limit=50")).json(),
      );
      expect(multiId2.groups).toHaveLength(18);

      // projectRoot with symlink & trailing slash normalization + parent-includes-subprojects expansion.
      const rootAlias = join(env.root, "suite-link");
      symlinkSync(env.parentDir, rootAlias);
      const byRoot = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?projectRoot=${encodeURIComponent(`${rootAlias}/`)}&limit=50`)).json(),
      );
      expect(byRoot.groups).toHaveLength(30);
      expect(new Set(byRoot.groups.map((g) => g.projectId))).toEqual(new Set(["suite", "subapp"]));

      // Comma-separated projectRoots.
      const byRoots = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?projectRoots=${encodeURIComponent(`${env.childDir},${env.otherDir}`)}&limit=50`)).json(),
      );
      expect(byRoots.groups).toHaveLength(18);

      // Unknown project returns empty list cleanly.
      const unknownProj = ActivityResponseSchema.parse(await (await env.call("/api/activity?projectId=does-not-exist")).json());
      expect(unknownProj.groups).toEqual([]);
      expect(unknownProj.hasMore).toBe(false);
      expect(unknownProj.nextCursor).toBeNull();
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("R1 M1 + Minor 1: partial feed indexes avoid temp B-tree, cursor ties break on project_id, and empty occurredAt falls back to ts", async () => {
    const env = makeFullApiEnv("pa-thr13-m1-");
    try {
      const planDetails = (sql: string) =>
        env.db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((row) => row.detail)
          .join(" | ");

      const unfilteredPlan = planDetails(
        `SELECT project_id, event_id, ts, occurred_at, payload_json FROM activity_events
         WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread')
         ORDER BY occurred_at DESC, ts DESC, event_id DESC, project_id DESC LIMIT 31`,
      );
      expect(unfilteredPlan).toContain("idx_activity_events_feed");
      expect(unfilteredPlan).not.toContain("TEMP B-TREE");

      const unfilteredCursorPlan = planDetails(
        `SELECT project_id, event_id, ts, occurred_at, payload_json FROM activity_events
         WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread')
           AND (occurred_at, ts, event_id, project_id) < ('2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'ev-1', 'suite')
         ORDER BY occurred_at DESC, ts DESC, event_id DESC, project_id DESC LIMIT 31`,
      );
      expect(unfilteredCursorPlan).toContain("idx_activity_events_feed");
      expect(unfilteredCursorPlan).not.toContain("TEMP B-TREE");

      const singleProjPlan = planDetails(
        `SELECT project_id, event_id, ts, occurred_at, payload_json FROM activity_events
         WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread') AND project_id = 'suite'
         ORDER BY occurred_at DESC, ts DESC, event_id DESC, project_id DESC LIMIT 31`,
      );
      expect(singleProjPlan).toContain("idx_activity_events_project_feed");
      expect(singleProjPlan).not.toContain("TEMP B-TREE");

      const singleProjCursorPlan = planDetails(
        `SELECT project_id, event_id, ts, occurred_at, payload_json FROM activity_events
         WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread') AND project_id = 'suite'
           AND (occurred_at, ts, event_id, project_id) < ('2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'ev-1', 'suite')
         ORDER BY occurred_at DESC, ts DESC, event_id DESC, project_id DESC LIMIT 31`,
      );
      expect(singleProjCursorPlan).toContain("idx_activity_events_project_feed");
      expect(singleProjCursorPlan).not.toContain("TEMP B-TREE");

      // Seed identical (occurred_at, ts, event_id) across two projects + one event with empty occurredAt: "".
      const allowed = [env.privat, env.projects];
      const tiedTs = "2026-12-01T12:00:00.000Z";
      const tiedSource: SourceRef = { kind: "meeting", noteId: 501, title: "Shared sync", occurredAt: tiedTs };
      for (const [projectId, projectRoot, itemId] of [
        ["suite", env.parentDir, "tied-a"],
        ["gamma", env.otherDir, "tied-b"],
      ] as const) {
        appendLogEvents(
          projectRoot,
          projectId,
          allowed,
          [
            {
              v: 1,
              eventId: "shared-ev-id",
              type: "stored",
              ts: tiedTs,
              source: tiedSource,
              items: [{ id: itemId, kind: "todo.add", file: ".todos/README.md", text: `Tied ${projectId}`, quote: `tied ${projectId}` }],
            },
            {
              v: 1,
              eventId: `shared-ev-app-${projectId}`,
              type: "applied",
              ts: tiedTs,
              storedEventId: "shared-ev-id",
              source: tiedSource,
              itemId,
              kind: "todo.add",
              file: ".todos/README.md",
              text: `Tied ${projectId}`,
            },
          ],
          env.root,
        );
      }

      // Empty occurredAt: "" must fall back to event.ts instead of storing empty string.
      const fallbackTs = "2026-12-01T11:00:00.000Z";
      const emptyOccurredSource: SourceRef = { kind: "meeting", noteId: 502, title: "Empty occurredAt", occurredAt: "" };
      appendLogEvents(
        env.childDir,
        "subapp",
        allowed,
        [
          {
            v: 1,
            eventId: "empty-occ-ev",
            type: "stored",
            ts: fallbackTs,
            source: emptyOccurredSource,
            items: [{ id: "empty-occ-1", kind: "todo.add", file: ".todos/README.md", text: "Fallback task", quote: "fallback" }],
          },
        ],
        env.root,
      );

      const p1 = ActivityResponseSchema.parse(await (await env.call("/api/activity?limit=1")).json());
      expect(p1.groups).toHaveLength(1);
      expect(p1.hasMore).toBe(true);
      expect(decodeActivityCursor(p1.nextCursor!)?.projectId).toBe(p1.groups[0]!.projectId);

      const p2 = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?limit=1&cursor=${encodeURIComponent(p1.nextCursor!)}`)).json(),
      );
      expect(p2.groups).toHaveLength(1);
      expect(p2.groups[0]!.projectId).not.toBe(p1.groups[0]!.projectId);
      expect(new Set([p1.groups[0]!.projectId, p2.groups[0]!.projectId])).toEqual(new Set(["suite", "gamma"]));

      const p3 = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?limit=1&cursor=${encodeURIComponent(p2.nextCursor!)}`)).json(),
      );
      expect(p3.groups).toHaveLength(1);
      expect(p3.groups[0]!.projectId).toBe("subapp");
      expect(p3.hasMore).toBe(false);

      const occRow = env.db
        .query<{ occurred_at: string | null }, [string, string]>(
          "SELECT occurred_at FROM activity_events WHERE project_id = ? AND event_id = ?",
        )
        .get("subapp", "empty-occ-ev");
      expect(occRow?.occurred_at).toBe(fallbackTs);
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("R1 M2: deleting a to-do with a sole Note sub-bullet succeeds cleanly while subtasks still fail with 422 unsupported", async () => {
    const env = makeFullApiEnv("pa-thr11-m2-");
    try {
      const file = join(env.otherDir, ".todos/README.md");
      writeFileSync(
        file,
        [
          "# Todos",
          "",
          "- [ ] Task with note <!-- pa id=t-noted -->",
          "  - Note: Remove me with task",
          "- [ ] Task with subtask <!-- pa id=t-sub -->",
          "  - Note: Keep me safe",
          "  - [ ] Nested child <!-- pa id=t-nested -->",
          "- [ ] Untouched survivor <!-- pa id=t-keep -->",
          "",
        ].join("\n"),
      );

      // Direct writeTodoEdit deletes a noted task + its sole note line cleanly.
      const standaloneDir = tempDir("pa-thr11-m2-unit-");
      const standaloneFile = join(standaloneDir, "todos.md");
      const standaloneInitial = "- [ ] Solo noted <!-- pa id=t1111111 -->\n  - Note: Gone together\n- [ ] Keep <!-- pa id=t2222222 -->\n";
      writeFileSync(standaloneFile, standaloneInitial);
      expect(
        writeTodoEdit(
          standaloneFile,
          standaloneFile,
          todosRevision(standaloneFile, standaloneInitial),
          { type: "delete", line: 1, current: "Solo noted" },
          () => {},
        ),
      ).toBe("ok");
      expect(readFileSync(standaloneFile, "utf8")).toBe("- [ ] Keep <!-- pa id=t2222222 -->\n");

      // HTTP POST /api/todos/items deletes noted task cleanly, leaving untouched lines intact.
      const session = "m2-delete-session";
      expect((await env.call("/api/todos/edit/begin", "POST", { session })).status).toBe(200);
      const todos1 = TodosResponseSchema.parse(await (await env.call("/api/todos")).json());
      const gamma1 = todos1.projects.find((p) => p.projectId === "gamma")!;
      const delNoted = await env.call("/api/todos/items", "POST", {
        root: env.otherDir,
        session,
        revision: gamma1.revision!,
        file: ".todos/README.md",
        edit: { type: "delete", line: 3, current: "Task with note" },
      });
      expect(delNoted.status).toBe(200);
      const afterNoted = readFileSync(file, "utf8");
      expect(afterNoted).not.toContain("Task with note");
      expect(afterNoted).not.toContain("Remove me with task");
      expect(afterNoted).toContain("- [ ] Untouched survivor <!-- pa id=t-keep -->");

      // Deleting a task that also has a nested subtask is still refused with 422 unsupported.
      const todos2 = TodosResponseSchema.parse(await (await env.call("/api/todos")).json());
      const gamma2 = todos2.projects.find((p) => p.projectId === "gamma")!;
      const delSub = await env.call("/api/todos/items", "POST", {
        root: env.otherDir,
        session,
        revision: gamma2.revision!,
        file: ".todos/README.md",
        edit: { type: "delete", line: 3, current: "Task with subtask" },
      });
      expect(delSub.status).toBe(422);
      expect(readFileSync(file, "utf8")).toContain("Task with subtask");
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("R1 M3: non-status to-do edits preserve manual wish overrides and todo.add indexes non-open status", async () => {
    const env = makeFullApiEnv("pa-thr11-m3-");
    try {
      // 1. Set manual wish status override to open (while linked to-dos derive partly).
      const wishSession = "m3-wish-session";
      expect((await env.call("/api/chat-wishes/edit/begin", "POST", { root: env.parentDir, session: wishSession })).status).toBe(200);
      const wishes1 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const suite1 = wishes1.projects.find((p) => p.projectId === "suite")!;
      expect(
        (
          await env.call("/api/chat-wishes/items", "POST", {
            root: env.parentDir,
            session: wishSession,
            revision: suite1.list.revision,
            edit: { type: "set", line: 5, textMd: "Unified search", status: "open" },
          })
        ).status,
      ).toBe(200);

      const wishesAfterOverride = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const wishOverride = wishesAfterOverride.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(wishOverride.derivedStatus).toBe("partly");
      expect(wishOverride.effectiveStatus).toBe("open");

      // 2. Wait briefly then perform a non-status edit (text + note) on the linked to-do.
      await Bun.sleep(15);
      const todoSession = "m3-todo-session";
      expect((await env.call("/api/todos/edit/begin", "POST", { session: todoSession })).status).toBe(200);
      const todos1 = TodosResponseSchema.parse(await (await env.call("/api/todos")).json());
      const subapp1 = todos1.projects.find((p) => p.projectId === "subapp")!;
      const editNonStatus = await env.call("/api/todos/items", "POST", {
        root: env.childDir,
        session: todoSession,
        revision: subapp1.revision!,
        file: ".todos/README.md",
        edit: { type: "set", line: 3, current: "Wire search UI", text: "Wire search UI v2", note: "Updated note only" },
      });
      expect(editNonStatus.status).toBe(200);
      expect(getIndexedItem(env.db, "subapp", "t-child")?.lastStatusTs).toBeNull();

      // Manual wish override must still win!
      const wishesAfterNonStatus = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const wishAfterNonStatus = wishesAfterNonStatus.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(wishAfterNonStatus.effectiveStatus).toBe("open");

      // 3. Direct todo.add with status="partly" indexes status="partly" (and updates on ON CONFLICT replay).
      const src: SourceRef = { kind: "app", occurredAt: "2026-12-01T10:00:00.000Z" };
      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "m3-add-1",
          type: "stored",
          ts: "2026-12-01T10:00:00.000Z",
          source: src,
          items: [{ id: "t-partly-1", kind: "todo.add", file: ".todos/README.md", text: "Started task", status: "partly" }],
        },
      ]);
      expect(getIndexedItem(env.db, "gamma", "t-partly-1")?.status).toBe("partly");
      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "m3-add-2",
          type: "stored",
          ts: "2026-12-01T10:01:00.000Z",
          source: src,
          items: [{ id: "t-partly-1", kind: "todo.add", file: ".todos/README.md", text: "Started task", status: "done" }],
        },
      ]);
      expect(getIndexedItem(env.db, "gamma", "t-partly-1")?.status).toBe("done");
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("R1 M4: todo.add undo refuses to delete a user-started partly to-do with changed_by_user", async () => {
    const env = makeFullApiEnv("pa-thr11-m4-");
    try {
      const allowed = [env.privat, env.projects];
      const ts = "2026-12-01T14:00:00.000Z";
      const source: SourceRef = { kind: "meeting", noteId: 777, title: "Planning", occurredAt: ts };
      const todoFile = join(env.otherDir, ".todos/README.md");
      // Put the task on disk already changed by the user to `[/]` (partly).
      writeFileSync(todoFile, "# Todos\n\n- [/] Draft architecture <!-- pa id=t-undo-m4 n=777 -->\n");
      appendLogEvents(
        env.otherDir,
        "gamma",
        allowed,
        [
          {
            v: 1,
            eventId: "m4-stored",
            type: "stored",
            ts,
            source,
            items: [{ id: "t-undo-m4", kind: "todo.add", file: ".todos/README.md", text: "Draft architecture", noteId: 777 }],
          },
          {
            v: 1,
            eventId: "m4-applied",
            type: "applied",
            ts,
            storedEventId: "m4-stored",
            source,
            itemId: "t-undo-m4",
            kind: "todo.add",
            file: ".todos/README.md",
            text: "Draft architecture",
          },
        ],
        env.root,
      );

      const act = ActivityResponseSchema.parse(await (await env.call("/api/activity?projectId=gamma")).json());
      const item = act.groups[0]?.items.find((i) => i.itemId === "t-undo-m4");
      expect(item?.canUndo).toBe(false);
      expect(item?.undoRefusalReason).toBe("changed_by_user");

      const undoRes = await env.call("/api/activity/undo", "POST", {
        projectId: "gamma",
        storedEventId: "m4-stored",
        itemIds: ["t-undo-m4"],
      });
      const undoBody = ActivityUndoResponseSchema.parse(await undoRes.json());
      expect(undoBody.ok).toBe(false);
      expect(undoBody.refused).toEqual([{ itemId: "t-undo-m4", kind: "todo.add", reason: "changed_by_user" }]);
      expect(readFileSync(todoFile, "utf8")).toContain("- [/] Draft architecture <!-- pa id=t-undo-m4 n=777 -->");
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("R1 Minors 2, 3 & 4: reopened normalization in index, whitespace-only wish notes, and detached subproject root filtering", async () => {
    const env = makeFullApiEnv("pa-thr11-minors-");
    try {
      // Minor 2: legacy "reopened" in wish.add, wish.status, and undone is normalized to "open".
      const src: SourceRef = { kind: "meeting", noteId: 808, title: "Retro", occurredAt: "2026-12-01T15:00:00.000Z" };
      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "min2-add",
          type: "stored",
          ts: "2026-12-01T15:00:00.000Z",
          source: src,
          items: [{ id: "w-leg-1", kind: "wish.add", file: ".chat-wishes/wishes.md", heading: "Core", text: "Legacy wish", status: "reopened" }],
        },
      ]);
      expect(getIndexedItem(env.db, "gamma", "w-leg-1")?.status).toBe("open");

      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "min2-status",
          type: "applied",
          ts: "2026-12-01T15:01:00.000Z",
          storedEventId: "min2-add",
          source: src,
          itemId: "w-leg-1",
          kind: "wish.status",
          file: ".chat-wishes/wishes.md",
          status: "reopened",
        },
      ]);
      expect(getIndexedItem(env.db, "gamma", "w-leg-1")?.status).toBe("open");

      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "min2-undone",
          type: "undone",
          ts: "2026-12-01T15:02:00.000Z",
          targetEventId: "min2-add",
          source: { kind: "app", occurredAt: "2026-12-01T15:02:00.000Z" },
          itemId: "w-leg-1",
          itemKind: "wish.status",
          restoredStatus: "reopened",
        },
      ]);
      expect(getIndexedItem(env.db, "gamma", "w-leg-1")?.status).toBe("open");

      // Minor 3: whitespace-only `- Note:   ` is ignored by both parser and wishesEdit.
      const wsWishMd = "## Core\n\n- ⬜ Whitespace note wish <!-- pa id=w-ws -->\n  - Note:   \n  - Extra detail\n";
      expect(parseWishes(wsWishMd).sections[0]?.wishes[0]?.note).toBeNull();
      const editedWsWish = applyWishEdit(wsWishMd, { type: "set", line: 3, textMd: "Whitespace note wish", note: "Real note" });
      expect(editedWsWish).toContain("- ⬜ Whitespace note wish <!-- pa id=w-ws -->\n  - Note: Real note\n  - Note:   \n");
      expect(parseWishes(editedWsWish).sections[0]?.wishes[0]?.note).toBe("Real note");

      // Minor 4: detaching subapp (`parentOverride = ""`) excludes it from `projectRoot=<suiteDir>`, while unregistered parent folder still falls back to `isExactWithin`.
      const allowed = [env.privat, env.projects];
      for (const [projectId, projectRoot, ts, idx] of [
        ["suite", env.parentDir, "2026-12-01T16:00:00.000Z", 1],
        ["subapp", env.childDir, "2026-12-01T16:01:00.000Z", 2],
      ] as const) {
        const source: SourceRef = { kind: "meeting", noteId: 900 + idx, title: `M ${projectId}`, occurredAt: ts };
        appendLogEvents(
          projectRoot,
          projectId,
          allowed,
          [
            {
              v: 1,
              eventId: `min4-${projectId}`,
              type: "stored",
              ts,
              source,
              items: [{ id: `min4-item-${projectId}`, kind: "todo.add", file: ".todos/README.md", text: `Task ${projectId}` }],
            },
          ],
          env.root,
        );
      }

      expect((await env.call("/api/projects/parent", "POST", { projectId: "subapp", parentId: null })).status).toBe(200);
      const suiteRootOnly = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?projectRoot=${encodeURIComponent(env.parentDir)}`)).json(),
      );
      expect(suiteRootOnly.groups.map((g) => g.projectId)).toEqual(["suite"]);

      // Unregistered parent folder (`privat`) still falls back to path containment and returns both.
      const privatFolder = ActivityResponseSchema.parse(
        await (await env.call(`/api/activity?projectRoot=${encodeURIComponent(env.privat)}`)).json(),
      );
      expect(new Set(privatFolder.groups.map((g) => g.projectId))).toEqual(new Set(["suite", "subapp"]));
    } finally {
      env.db.close();
    }
  }, 15_000);

  test("Wave 2B: HTTP sub-point editing (set_sub/delete_sub), subItems exposure, FIFO lock, and R2 Minor nullable todo.set status", async () => {
    const env = makeFullApiEnv("pa-wave2b-subpoint-");
    try {
      const wishesFile = join(env.parentDir, ".chat-wishes/wishes.md");
      const initialWishes = [
        "# Chat wishes",
        "",
        "## Core",
        "",
        "- ⬜ Unified search <!-- pa id=w-search -->",
        "  - Support fuzzy matching",
        "  * Keep keyboard focus <!-- pa id=sub-focus -->",
        "  - Note: Top priority",
        "  - Change: both",
        "  - Council: Opus / Sol r1 9/9",
        "  - Multi-line detail",
        "    continuation line",
        "  - Parent detail",
        "    - Nested child",
        "- 🟡 Other wish",
        "",
      ].join("\n");
      writeFileSync(wishesFile, initialWishes);

      // 1. GET /api/chat-wishes exposes subItems with exact 1-based line & trimmed text, keeping detailMd intact.
      const snap1 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const suite1 = snap1.projects.find((p) => p.projectId === "suite")!;
      const search1 = suite1.list.sections[0]!.wishes.find((w) => w.id === "w-search")!;
      expect(search1.subItems).toEqual([
        { line: 6, text: "Support fuzzy matching" },
        { line: 7, text: "Keep keyboard focus" },
      ]);
      expect(search1.detailMd).toContain("- Support fuzzy matching");
      expect(search1.detailMd).toContain("Multi-line detail");

      // 2. POST /api/chat-wishes/items set_sub preserves `* ` marker, PA comment, and every other line byte-identical.
      const session = "wave2b-wish-session";
      expect((await env.call("/api/chat-wishes/edit/begin", "POST", { root: env.parentDir, session })).status).toBe(200);
      const setSubRes = await env.call("/api/chat-wishes/items", "POST", {
        root: env.parentDir,
        session,
        revision: suite1.list.revision,
        edit: {
          type: "set_sub",
          line: 5,
          textMd: "Unified search",
          subLine: 7,
          current: "Keep keyboard focus",
          text: "Keep keyboard focus after filter",
        },
      });
      expect(setSubRes.status).toBe(200);
      const afterSetSub = readFileSync(wishesFile, "utf8");
      const beforeLines = initialWishes.split(/(?<=\n)/);
      const afterLines = afterSetSub.split(/(?<=\n)/);
      expect(afterLines).toHaveLength(beforeLines.length);
      for (let i = 0; i < beforeLines.length; i++) {
        if (i === 6) expect(afterLines[i]).toBe("  * Keep keyboard focus after filter <!-- pa id=sub-focus -->\n");
        else expect(afterLines[i]).toBe(beforeLines[i]);
      }

      // 3. Stale revision, empty text (400), whitespace text (422), and unsupported targets (422) are rejected.
      const staleRes = await env.call("/api/chat-wishes/items", "POST", {
        root: env.parentDir,
        session,
        revision: suite1.list.revision,
        edit: { type: "delete_sub", line: 5, textMd: "Unified search", subLine: 6, current: "Support fuzzy matching" },
      });
      expect(staleRes.status).toBe(409);
      expect(await staleRes.json()).toEqual({ error: "stale" });

      const snap2 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      const rev2 = snap2.projects.find((p) => p.projectId === "suite")!.list.revision;

      expect(
        (
          await env.call("/api/chat-wishes/items", "POST", {
            root: env.parentDir,
            session,
            revision: rev2,
            edit: { type: "set_sub", line: 5, textMd: "Unified search", subLine: 6, current: "Support fuzzy matching", text: "" },
          })
        ).status,
      ).toBe(400);

      for (const badEdit of [
        { type: "set_sub", line: 5, textMd: "Unified search", subLine: 6, current: "Support fuzzy matching", text: "   " },
        { type: "set_sub", line: 5, textMd: "Unified search", subLine: 8, current: "Note: Top priority", text: "Oops" },
        { type: "delete_sub", line: 5, textMd: "Unified search", subLine: 9, current: "Change: both" },
        { type: "delete_sub", line: 5, textMd: "Unified search", subLine: 10, current: "Council: Opus / Sol r1 9/9" },
        { type: "delete_sub", line: 5, textMd: "Unified search", subLine: 11, current: "Multi-line detail" },
        { type: "delete_sub", line: 5, textMd: "Unified search", subLine: 13, current: "Parent detail" },
      ]) {
        const res = await env.call("/api/chat-wishes/wishes", "POST", {
          root: env.parentDir,
          session,
          revision: rev2,
          edit: badEdit,
        });
        expect(res.status).toBe(422);
        expect(await res.json()).toEqual({ error: "unsupported" });
      }

      // 4. FIFO project lock serializes POST /api/chat-wishes/wishes delete_sub behind an active project lock.
      let releaseLock = () => {};
      const lockHeld = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let lockEntered = () => {};
      const entered = new Promise<void>((resolve) => {
        lockEntered = resolve;
      });
      const holder = env.watcher.locks.withProject("suite", async () => {
        lockEntered();
        await lockHeld;
      });
      await entered;

      let deleteFinished = false;
      const deleteReq = env
        .call("/api/chat-wishes/wishes", "POST", {
          root: env.parentDir,
          session,
          revision: rev2,
          edit: { type: "delete_sub", line: 5, textMd: "Unified search", subLine: 6, current: "Support fuzzy matching" },
        })
        .then((res) => {
          deleteFinished = true;
          return res;
        });
      await Bun.sleep(20);
      expect(deleteFinished).toBe(false);
      releaseLock();
      await holder;
      const deleteRes = await deleteReq;
      expect(deleteRes.status).toBe(200);
      const afterDelete = readFileSync(wishesFile, "utf8");
      expect(afterDelete).toBe([...afterLines.slice(0, 5), ...afterLines.slice(6)].join(""));

      const snap3 = (await (await env.call("/api/chat-wishes")).json()) as ChatWishesResponse;
      expect(snap3.projects.find((p) => p.projectId === "suite")!.list.sections[0]!.wishes.find((w) => w.id === "w-search")!.subItems).toEqual([
        { line: 6, text: "Keep keyboard focus after filter" },
      ]);

      // 5. Wave 1C R2 Minor fix: unindexed todo.set without status stores status=null so a later transition to "open" advances last_status_ts.
      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "r2-nonstatus-1",
          type: "applied",
          ts: "2026-12-02T10:00:00.000Z",
          source: { kind: "app", session: "s-r2", occurredAt: "2026-12-02T10:00:00.000Z" },
          itemId: "t-unindexed-r2",
          kind: "todo.set",
          file: ".todos/README.md",
          text: "Renamed before indexing",
        },
      ]);
      const indexed1 = getIndexedItem(env.db, "gamma", "t-unindexed-r2");
      expect(indexed1?.status).toBeNull();
      expect(indexed1?.lastStatusTs).toBeNull();

      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "r2-to-open-2",
          type: "applied",
          ts: "2026-12-02T10:05:00.000Z",
          source: { kind: "app", session: "s-r2", occurredAt: "2026-12-02T10:05:00.000Z" },
          itemId: "t-unindexed-r2",
          kind: "todo.set",
          file: ".todos/README.md",
          text: "Renamed before indexing",
          status: "open",
        },
      ]);
      const indexed2 = getIndexedItem(env.db, "gamma", "t-unindexed-r2");
      expect(indexed2?.status).toBe("open");
      expect(indexed2?.lastStatusTs).toBe("2026-12-02T10:05:00.000Z");

      // Repeating status="open" without changing status must not advance lastStatusTs.
      indexLogEvents(env.db, "gamma", [
        {
          v: 1,
          eventId: "r2-same-open-3",
          type: "applied",
          ts: "2026-12-02T10:10:00.000Z",
          source: { kind: "app", session: "s-r2", occurredAt: "2026-12-02T10:10:00.000Z" },
          itemId: "t-unindexed-r2",
          kind: "todo.set",
          file: ".todos/README.md",
          text: "Edited text only",
          status: "open",
        },
      ]);
      expect(getIndexedItem(env.db, "gamma", "t-unindexed-r2")?.lastStatusTs).toBe("2026-12-02T10:05:00.000Z");
    } finally {
      env.db.close();
    }
  }, 15_000);
});
