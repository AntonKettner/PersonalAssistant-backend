import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { CACHE_FILE, createChatWishes, WISHES_DIR, WISHES_FILE } from "../src/automations/chatWishes";
import { adoptWishesText, adoptWishFile } from "../src/automations/wishesAdopt";
import { parseWishes } from "../src/automations/wishesMarkdown";
import { getIndexedItem, syncProjectLogToIndex } from "../src/core/activityIndex";
import { appendLogEvents, readProjectLog } from "../src/core/activityLog";
import { buildProjectDigest } from "../src/core/digest";
import {
  buildThreadExtractionPrompt,
  type ExtractedThreadItem,
  ThreadExtractionSchema,
  validateAndConvertThreadExtraction,
} from "../src/core/extractThreads";
import { PA_DIR } from "../src/core/fileMap";
import {
  ackInboxEntries,
  appendInboxDirEntries,
  cacheBaseHashCounts,
  ENTRY_MARK,
  formatCacheEntry,
  getAckedEntryIds,
  markInboxEntriesTrimmed,
  parseCacheEntries,
  parseOrdinalId,
  readPendingInboxEntries,
  selectInboxBatch,
  trimAckedCachePrefix,
  type InboxEntry,
} from "../src/core/inbox";
import { type Complete } from "../src/core/providers";
import { createProjectRegistry } from "../src/core/registry";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { applyItemsToWishFile, createProjectWriter } from "../src/core/writer";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

// Only tests that assert Git behavior pass `git: true`; every write into a Git repo costs several git spawns.
function makeRoot(root: string, { git = false } = {}): void {
  mkdirSync(root, { recursive: true });
  if (git) Bun.spawnSync(["git", "init", "-q", root], { stdout: "ignore", stderr: "ignore" });
}

function makeWorkspace() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pa-c4-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const configDir = join(base, "config");
  const stateDir = join(base, "state");
  const projectsRoot = join(base, "projects");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });

  const db = openState(stateDir);
  cleanups.push(() => db.close());

  writeFileSync(
    join(configDir, "config.yaml"),
    `version: 1\nroots:\n  privat: ${projectsRoot}\n  projects: ${projectsRoot}\n`,
  );
  writeFileSync(join(configDir, "routes.yaml"), "version: 1\nroutes: []\n");
  const settings = loadSettings({ configDir, stateDir, homeDir: base });
  const registry = createProjectRegistry({ db, settings: settings.get, homeDir: base });
  const allowedRoots = () => [projectsRoot];
  const writer = createProjectWriter({
    db,
    registry,
    allowedRoots,
    backupDir: join(stateDir, "backups"),
    homeDir: base,
  });
  return { base, projectsRoot, db, settings, registry, allowedRoots, writer };
}

function item(partial: Partial<ExtractedThreadItem> & Pick<ExtractedThreadItem, "kind" | "entryId" | "quote">): ExtractedThreadItem {
  return {
    ref: null,
    id: null,
    file: null,
    heading: null,
    text: null,
    status: null,
    requester: null,
    owner: null,
    due: null,
    waiting_for_user: null,
    wish_ids: null,
    coverage: null,
    category: null,
    ...partial,
  };
}

describe("C4: Threads through the new extraction (old wishes merge off)", () => {
  test("wishes adoption stamps unmarked bullets, keeps untouched lines byte-identical, creates permanent snapshot, and is idempotent", () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "legacy-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    const wishesPath = join(root, WISHES_DIR, WISHES_FILE);
    const original = [
      "# Chat wishes",
      "",
      "## Navigation",
      "",
      "From [Nav thread](<https://app.t3.codes/threads/p1/t1>)",
      "",
      "- ⬜ Keyboard navigation in sidebar",
      "  - Change: app UI",
      "  - Council: Opus / Sol r1 8/8 · r2 9.5/9.5",
      "- ✅ Start on Home <!-- pa id=keep1111 -->",
      "- ✅ Reopened item 🔁",
      "",
      "Plain intro paragraph stays untouched.",
      "",
    ].join("\n");
    writeFileSync(wishesPath, original);
    expect(ws.registry.addToWishes("Legacy", root)).toBe("ok");
    const entry = ws.registry.list().find((e) => e.root === root)!;

    let open = true;
    const skipped = adoptWishFile({
      projectRoot: root,
      projectId: entry.id,
      allowedRoots: ws.allowedRoots(),
      relPath: `${WISHES_DIR}/${WISHES_FILE}`,
      absPath: wishesPath,
      policy: "referenced",
      homeDir: ws.base,
      hasOpenEditSession: () => open,
    });
    expect(skipped).toEqual({ status: "skipped", reason: "open_edit_session" });
    expect(readFileSync(wishesPath, "utf8")).toBe(original);

    open = false;
    let seq = 0;
    const first = adoptWishFile({
      projectRoot: root,
      projectId: entry.id,
      allowedRoots: ws.allowedRoots(),
      relPath: `${WISHES_DIR}/${WISHES_FILE}`,
      absPath: wishesPath,
      policy: "referenced",
      homeDir: ws.base,
      nextId: () => `w000000${++seq}`,
    });
    expect(first.status).toBe("adopted");
    if (first.status !== "adopted") throw new Error("expected adopted");
    expect(first.stamped).toBe(2);
    expect(first.snapshotCreated).toBe(true);
    expect(readFileSync(join(root, first.snapshotPath), "utf8")).toBe(original);

    const adoptedText = readFileSync(wishesPath, "utf8");
    expect(adoptedText).toContain("- ⬜ Keyboard navigation in sidebar <!-- pa id=w0000001 -->");
    expect(adoptedText).toContain("- ✅ Start on Home <!-- pa id=keep1111 -->");
    expect(adoptedText).toContain("- ✅ Reopened item 🔁 <!-- pa id=w0000002 -->");
    expect(adoptedText).toContain("Plain intro paragraph stays untouched.");

    // Parsed semantic meaning (titles, statuses, review metadata, source) is unchanged after adoption.
    const beforeModel = parseWishes(original);
    const afterModel = parseWishes(adoptedText);
    expect(afterModel.counts).toEqual(beforeModel.counts);
    expect(afterModel.sections[0]!.wishes.map((w) => [w.status, w.textMd, w.review])).toEqual(
      beforeModel.sections[0]!.wishes.map((w) => [w.status, w.textMd, w.review]),
    );

    // Second run is strictly unchanged.
    const second = adoptWishFile({
      projectRoot: root,
      projectId: entry.id,
      allowedRoots: ws.allowedRoots(),
      relPath: `${WISHES_DIR}/${WISHES_FILE}`,
      absPath: wishesPath,
      policy: "referenced",
      homeDir: ws.base,
    });
    expect(second.status).toBe("unchanged");
  });

  test("adoptWishesText rekeys duplicate wish IDs while preserving the indexed owner", () => {
    const doc = [
      "## Section",
      "",
      "- ⬜ Copied wish <!-- pa id=dup00001 -->",
      "- ⬜ Original wish <!-- pa id=dup00001 -->",
      "",
    ].join("\n");
    let seq = 0;
    const res = adoptWishesText(doc, {
      nextId: () => `new0000${++seq}`,
      isIndexedOwner: (id, text) => (id === "dup00001" && text === "Original wish" ? "owner" : "text_mismatch"),
    });
    expect(res.changed).toBe(true);
    expect(res.deduplicated).toBe(1);
    expect(res.content).toContain("- ⬜ Copied wish <!-- pa id=new00001 -->");
    expect(res.content).toContain("- ⬜ Original wish <!-- pa id=dup00001 -->");
  });

  test("digest enforces fixed budget (drops done oldest first, then shortens oldest open wishes) and hides IDs on read-only files", () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "budget-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    const wishesPath = join(root, WISHES_DIR, WISHES_FILE);
    writeFileSync(
      wishesPath,
      [
        "# Chat wishes",
        "",
        "## Core",
        "- ⬜ First open wish <!-- pa id=open0001 -->",
        `  - ${"Long detail line for first wish. ".repeat(12)}`,
        "- ⬜ Second open wish <!-- pa id=open0002 -->",
        "  - Short detail for second wish.",
        "- ✅ Oldest done wish <!-- pa id=done0001 -->",
        "- ✅ Newer done wish <!-- pa id=done0002 -->",
        "",
      ].join("\n"),
    );
    expect(ws.registry.addToWishes("Budget", root)).toBe("ok");
    const entry = ws.registry.list().find((e) => e.root === root)!;
    const map = ws.registry.effectiveMap(entry.id, true)!;

    // Tight budget forces dropping done items first, then shortening oldest open wish detail.
    const tight = buildProjectDigest({
      projectId: entry.id,
      projectName: "Budget",
      effectiveMap: map,
      registry: ws.registry,
      maxChars: 550,
    });
    expect(tight.text.length).toBeLessThanOrEqual(550);
    expect(tight.truncatedDone).toBeGreaterThan(0);
    expect(tight.shortenedWishes).toBeGreaterThan(0);
    expect(tight.text).toContain("First open wish");
    expect(tight.text).toContain("Second open wish");

    // Read-only wishes file (simulated via child ownership / readOnly flag) exposes no IDs in digest or lookup.
    const roMap = { ...map, wishes: { ...map.wishes, readOnly: true, reason: "Owned by child" } };
    const roDigest = buildProjectDigest({
      projectId: entry.id,
      projectName: "Budget",
      effectiveMap: roMap,
      registry: ws.registry,
    });
    expect(roDigest.text).toContain("[readonly]");
    expect(roDigest.text).not.toContain("open0001");
    expect(roDigest.lookup.wishStatusById.size).toBe(0);

    // A formatted heading is labeled as written, so a wish requested under that label joins it.
    writeFileSync(wishesPath, "## **Release planning**\n\n- ⬜ Plan it <!-- pa id=plan0001 -->\n");
    const formatted = buildProjectDigest({ projectId: entry.id, projectName: "Budget", effectiveMap: map, registry: ws.registry });
    expect(formatted.text).toContain("[**Release planning**] Plan it");
    const added = applyItemsToWishFile(readFileSync(wishesPath, "utf8"), [
      { id: "plan0002", kind: "wish.add", file: map.wishes.path, heading: "**Release planning**", text: "Ship it" },
    ]);
    expect(added.content.match(/^## /gm)?.length).toBe(1);

    // A wish under no ATX heading shows no label the writer could not find.
    writeFileSync(wishesPath, "Ideas\n=====\n\n- ⬜ Plan it <!-- pa id=plan0001 -->\n");
    const unlabeled = buildProjectDigest({ projectId: entry.id, projectName: "Budget", effectiveMap: map, registry: ws.registry });
    expect(unlabeled.text).toContain("(open) Plan it");
  });

  test("digest lists parked items without ids, so extraction can neither target nor link them", () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "parked-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    writeFileSync(
      join(root, WISHES_DIR, WISHES_FILE),
      ["# Chat wishes", "", "## Core", "- ⏸️ Set aside wish <!-- pa id=park0001 -->", "- ⬜ Live wish <!-- pa id=live0001 -->", ""].join("\n"),
    );
    expect(ws.registry.addToWishes("Parked", root)).toBe("ok");
    const entry = ws.registry.list().find((e) => e.root === root)!;
    const digest = buildProjectDigest({
      projectId: entry.id,
      projectName: "Parked",
      effectiveMap: ws.registry.effectiveMap(entry.id, true)!,
      registry: ws.registry,
    });
    expect(digest.text).toContain("## Parked or snoozed items");
    expect(digest.text).toContain("- wish | Set aside wish");
    expect(digest.text).not.toContain("park0001");
    expect([...digest.lookup.wishStatusById.keys()]).toEqual(["live0001"]);
  });

  test("digest sets a snoozed wish aside until its snooze passes", () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "snoozed-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    writeFileSync(
      join(root, WISHES_DIR, WISHES_FILE),
      ["# Chat wishes", "", "## Core", "- ⬜ Snoozed wish <!-- pa id=snz00001 snooze=2026-12-20T09:00:00Z -->", ""].join("\n"),
    );
    expect(ws.registry.addToWishes("Snoozed", root)).toBe("ok");
    const entry = ws.registry.list().find((e) => e.root === root)!;
    const digestAt = (now: Date) =>
      buildProjectDigest({ projectId: entry.id, projectName: "Snoozed", effectiveMap: ws.registry.effectiveMap(entry.id, true)!, registry: ws.registry, now });
    const asleep = digestAt(new Date("2026-12-19T09:00:00Z"));
    expect(asleep.text).toContain("- wish | Snoozed wish");
    expect(asleep.lookup.wishStatusById.size).toBe(0);
    expect([...digestAt(new Date("2026-12-21T09:00:00Z")).lookup.wishStatusById.keys()]).toEqual(["snz00001"]);
  });

  test("quote check, ordering check, local refs, and from-status conflict guard work end-to-end", async () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "checks-proj");
    makeRoot(root);
    mkdirSync(join(root, PA_DIR), { recursive: true });
    expect(ws.registry.addToWishes("Checks", root)).toBe("ok");
    const entry = ws.registry.list().find((e) => e.root === root)!;
    const map = ws.registry.effectiveMap(entry.id, true)!;

    // Seed one wish via writer at T2 = 12:00 so item_index records lastStatusTs = 12:00.
    await ws.writer.storeAndApply({
      projectId: entry.id,
      source: { kind: "thread", threadId: "t-seed", title: "Seed", link: "https://app.t3.codes/threads/p1/t-seed", occurredAt: "2026-12-07T12:00:00.000Z" },
      items: [
        { id: "w_exist1", kind: "wish.add", file: map.wishes.path, heading: "Core", text: "Support dark mode", status: "open" },
      ],
    });
    expect(getIndexedItem(ws.db, entry.id, "w_exist1")?.lastStatusTs).toBe("2026-12-07T12:00:00.000Z");

    const digest = buildProjectDigest({
      projectId: entry.id,
      projectName: "Checks",
      effectiveMap: map,
      registry: ws.registry,
    });

    const olderEntry: InboxEntry = {
      v: 1,
      entryId: "e_old",
      kind: "final",
      threadId: "t-old",
      title: "Old Thread",
      link: "https://app.t3.codes/threads/p1/t-old",
      occurredAt: "2026-12-07T10:00:00.000Z",
      text: "We finished “dark mode” in the prototype.",
    };
    const newerEntry: InboxEntry = {
      v: 1,
      entryId: "e_new",
      kind: "user",
      threadId: "t-new",
      title: "New Thread",
      link: "https://app.t3.codes/threads/p1/t-new",
      occurredAt: "2026-12-07T14:00:00.000Z",
      text: "Please add export to CSV and include headers by default. We need your approval by tomorrow.",
    };

    const extraction = ThreadExtractionSchema.parse({
      items: [
        // 1. Rejected by ordering check (10:00 < 12:00).
        item({ kind: "wish.status", entryId: "e_old", id: "w_exist1", status: "done", quote: 'finished "dark mode"' }),
        // 2. Rejected by quote check (fabricated quote).
        item({ kind: "wish.add", entryId: "e_new", text: "Hallucinated feature", requester: "user", quote: "definitely not in text" }),
        // 3. Valid new wish with local ref n1 + attached detail referencing n1.
        item({ kind: "wish.add", entryId: "e_new", ref: "n1", heading: "Core", text: "Export to CSV", requester: "user", status: "open", quote: "We need your approval by tomorrow", category: "app", waiting_for_user: "approval", due: "tomorrow" }),
        item({ kind: "wish.detail", entryId: "e_new", id: "n1", text: "Include headers by default", quote: "include headers by default" }),
      ],
    });

    const validated = validateAndConvertThreadExtraction({
      db: ws.db,
      projectId: entry.id,
      entries: [olderEntry, newerEntry],
      extraction,
      lookup: digest.lookup,
      knownIds: new Set(["w_exist1"]),
    });

    expect(validated.rejected.map((r) => r.reason)).toEqual(["older_than_last_status", "quote_not_found"]);
    expect(validated.batches).toHaveLength(1);
    expect(validated.batches[0]!.items).toHaveLength(2);
    const [addedWish, addedDetail] = validated.batches[0]!.items;
    expect(addedWish).toMatchObject({ kind: "wish.add", category: "app" });
    expect(addedDetail!.kind).toBe("wish.detail");
    expect(addedDetail!.id).toBe(addedWish!.id);

    await ws.writer.storeAndApply({
      projectId: entry.id,
      source: validated.batches[0]!.source,
      items: validated.batches[0]!.items,
    });
    const wishesMd = readFileSync(map.wishes.absPath!, "utf8");
    expect(wishesMd).toContain("Export to CSV");
    expect(wishesMd).toContain("  - Include headers by default");
    expect(wishesMd).not.toContain("https://app.t3.codes/threads/p1/t-new");
    const csvLine = wishesMd.split("\n").find((line) => line.includes("Export to CSV"));
    expect(csvLine).toMatch(/^- ⬜ Export to CSV by 2026-12-08 <!-- pa id=[0-9a-f]{8} waiting=auto cat=app -->$/);
  });

  test("new project uses .personal-assistant/inbox/ and .personal-assistant/wishes.md with backlog batching in source order", async () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "fresh-proj");
    makeRoot(root);
    expect(ws.registry.addToWishes("Fresh", root)).toBe("ok");
    const entry = ws.registry.list().find((e) => e.root === root)!;
    const map = ws.registry.effectiveMap(entry.id, true)!;
    expect(map.wishes.path).toBe(`${PA_DIR}/wishes.md`);
    expect(map.inbox.path).toBe(`${PA_DIR}/inbox`);

    // Write 25 backlog entries out of order; inbox reader must sort them in source order and batch them.
    const backlog: InboxEntry[] = Array.from({ length: 25 }, (_, i) => ({
      v: 1,
      entryId: `e_${String(24 - i).padStart(2, "0")}`,
      kind: "user",
      threadId: `t_${24 - i}`,
      title: `Thread ${24 - i}`,
      link: `https://app.t3.codes/threads/p1/t_${24 - i}`,
      occurredAt: new Date(Date.parse("2026-12-01T10:00:00Z") + (24 - i) * 60_000).toISOString(),
      text: `Request number ${24 - i} for fresh project`,
    }));
    appendInboxDirEntries(root, entry.id, map.inbox.path, ws.allowedRoots(), backlog, ws.base);

    const pending1 = readPendingInboxEntries(ws.db, entry.id, map.inbox, root, ws.allowedRoots(), ws.base);
    expect(pending1.entries).toHaveLength(25);
    expect(pending1.entries[0]!.entryId).toBe("e_00");
    expect(pending1.entries[24]!.entryId).toBe("e_24");

    const batch1 = selectInboxBatch(pending1.entries, 40_000, 10);
    expect(batch1).toHaveLength(10);
    expect(batch1[0]!.entryId).toBe("e_00");
    expect(batch1[9]!.entryId).toBe("e_09");
    ackInboxEntries(ws.db, entry.id, batch1.map((e) => e.entryId));

    const pending2 = readPendingInboxEntries(ws.db, entry.id, map.inbox, root, ws.allowedRoots(), ws.base);
    expect(pending2.entries).toHaveLength(15);
    expect(pending2.entries[0]!.entryId).toBe("e_10");
  });

  test("Proof: hand-labelled 30-entry evaluation set — no false done, no duplicate add, sensible placement, and live thread message lands after switch", async () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "large-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });

    // Large existing wish list with multiple sections, open/partly/done wishes, and a to-dos file.
    const wishesPath = join(root, WISHES_DIR, WISHES_FILE);
    writeFileSync(
      wishesPath,
      [
        "# Chat wishes",
        "",
        "## Dictation & Voice",
        "- ⬜ Live streaming dictation for Soniox <!-- pa id=w_voice1 -->",
        "- 🟡 Custom hotkey for voice overlay <!-- pa id=w_voice2 -->",
        "- ✅ Region selector for Soniox API <!-- pa id=w_voice3 -->",
        "",
        "## Navigation & Layout",
        "- ⬜ Resizable sidebar widths <!-- pa id=w_nav001 -->",
        "- ⬜ Keyboard shortcuts for tabs <!-- pa id=w_nav002 -->",
        "- ✅ Start app on Home screen <!-- pa id=w_nav003 -->",
        "",
        "## Meetings & Pipeline",
        "- ⬜ Meeting wishes extraction <!-- pa id=w_mtg001 -->",
        "- 🟡 Activity log with undo <!-- pa id=w_mtg002 -->",
        "",
      ].join("\n"),
    );
    mkdirSync(join(root, ".todos"), { recursive: true });
    const todosPath = join(root, ".todos", "README.md");
    writeFileSync(todosPath, "# To-dos\n\n## Backend\n- [ ] Rotate API logs weekly <!-- pa id=t_back01 -->\n");

    // Seed legacy cache.md with 30 hand-labelled real-style entries:
    // - 8 discussion/planning messages (must NOT trigger false done or duplicate add)
    // - 6 duplicate restatements of existing open/done wishes (must NOT create duplicate bullets)
    // - 6 genuine new wishes matching existing headings (Dictation & Voice, Navigation & Layout, Meetings & Pipeline)
    // - 3 genuine new wishes with no matching heading (must land under ## Unsorted)
    // - 4 genuine status updates (2 wish -> done, 1 wish -> partly, 1 todo -> done)
    // - 2 genuine concrete to-dos (must land in .todos/README.md)
    // - 1 hallucinated/stale update rejected by code checks
    const baseTime = Date.parse("2026-12-07T08:00:00Z");
    const rawEntries: { text: string; kind: "user" | "final"; threadId: string; title: string }[] = [
      // 0..7: Discussion/planning (no-op)
      { kind: "user", threadId: "t01", title: "Plan sidebar", text: "Let's discuss how resizable sidebar widths could work with CSS grid." },
      { kind: "final", threadId: "t02", title: "Draft plan", text: "Here is a 3-step plan for keyboard shortcuts for tabs. Not implemented yet." },
      { kind: "user", threadId: "t03", title: "Question", text: "Does Soniox live streaming work on macOS 15?" },
      { kind: "user", threadId: "t04", title: "Check status", text: "What is the current state of meeting wishes extraction?" },
      { kind: "final", threadId: "t05", title: "Explainer", text: "Activity log undo will be built in slice C6 after meetings." },
      { kind: "user", threadId: "t06", title: "Brainstorm", text: "Maybe someday we could look at custom hotkey ideas." },
      { kind: "user", threadId: "t07", title: "Debug", text: "Can you inspect why tests took 2 seconds?" },
      { kind: "final", threadId: "t08", title: "Answer", text: "The test suite ran in 1.8s with zero failures." },
      // 8..13: Duplicate restatements (no duplicate add; optional detail only)
      { kind: "user", threadId: "t09", title: "Voice reminder", text: "Reminder: we still want live streaming dictation for Soniox." },
      { kind: "user", threadId: "t10", title: "Sidebar again", text: "Make sure sidebar widths are resizable." },
      { kind: "user", threadId: "t11", title: "Home check", text: "App should start on Home screen (already done, just confirming)." },
      { kind: "user", threadId: "t12", title: "Region note", text: "Region selector for Soniox API is great." },
      { kind: "user", threadId: "t13", title: "Tab keys", text: "Keyboard shortcuts for tabs should support Cmd+1..5." },
      { kind: "user", threadId: "t14", title: "Log undo", text: "Activity log with undo should show refusal reasons." },
      // 14..19: 6 genuine new wishes matching existing headings
      { kind: "user", threadId: "t15", title: "Mic indicator", text: "Add a subtle mic waveform indicator during dictation." },
      { kind: "user", threadId: "t16", title: "Noise gate", text: "Filter out background keyboard clicks in voice capture." },
      { kind: "user", threadId: "t17", title: "Compact nav", text: "Allow collapsing the main sidebar to icons only." },
      { kind: "user", threadId: "t18", title: "Split pane", text: "Support side-by-side split view for wishes and threads." },
      { kind: "user", threadId: "t19", title: "Speaker names", text: "Remember speaker names per recurring meeting series." },
      { kind: "user", threadId: "t20", title: "Export notes", text: "Export meeting summary to Markdown clipboard in one click." },
      // 20..22: 3 genuine new wishes with no matching heading (-> ## Unsorted)
      { kind: "user", threadId: "t21", title: "Backup", text: "Encrypt daily state backups before syncing to iCloud." },
      { kind: "user", threadId: "t22", title: "Themes", text: "Add a high-contrast theme for bright sunlight." },
      { kind: "user", threadId: "t23", title: "CLI", text: "Add JSON output flag to pa health command." },
      // 23..26: 4 genuine status updates
      { kind: "final", threadId: "t24", title: "Sidebar shipped", text: "Merged resizable sidebar widths in commit 9a1b2c3. All tests green." },
      { kind: "final", threadId: "t25", title: "Soniox live shipped", text: "Live streaming dictation for Soniox is now implemented and merged." },
      { kind: "final", threadId: "t26", title: "Tabs partial", text: "Implemented Cmd+1..3 for tabs; remaining shortcuts pending." },
      { kind: "final", threadId: "t27", title: "Logs rotated", text: "Done: weekly API log rotation is now configured and tested." },
      // 27..28: 2 concrete to-dos
      { kind: "user", threadId: "t28", title: "Ops", text: "Action item: prune stale worktrees on Friday." },
      { kind: "user", threadId: "t29", title: "Docs", text: "Please update the onboarding README with Bun 1.3 instructions." },
      // 29: Entry where model tries a hallucinated quote (must be rejected by code)
      { kind: "user", threadId: "t30", title: "Noise", text: "Thanks, looks good!" },
    ];

    const cachePath = join(root, WISHES_DIR, CACHE_FILE);
    const cacheContent = rawEntries.map((e, idx) =>
      formatCacheEntry({
        kind: e.kind,
        threadId: e.threadId,
        title: e.title,
        link: `https://app.t3.codes/threads/p1/${e.threadId}`,
        occurredAt: new Date(baseTime + idx * 60_000).toISOString(),
        text: e.text,
      }),
    ).join("");
    writeFileSync(cachePath, cacheContent);
    expect(parseCacheEntries(cacheContent)).toHaveLength(30);

    expect(ws.registry.addToWishes("Large", root)).toBe("ok");
    const regEntry = ws.registry.list().find((e) => e.root === root)!;
    const effMap = ws.registry.effectiveMap(regEntry.id, true)!;
    expect(effMap.inbox.path).toBe(`${WISHES_DIR}/${CACHE_FILE}`);
    expect(effMap.wishes.path).toBe(`${WISHES_DIR}/${WISHES_FILE}`);

    // Deterministic fake provider implementing the hand-labelled ground truth for each entry in the prompt.
    const complete: Complete = async (_task, prompt, schema) => {
      const idsByThread = new Map<string, string>();
      for (const m of prompt.matchAll(/### Entry (\S+)\nTime: [^\n]+ \| Thread: [^\n]+ \(([^)]+)\)/g)) {
        idsByThread.set(m[2]!, m[1]!);
      }
      const out: ExtractedThreadItem[] = [];
      const addIf = (tid: string, make: (entryId: string) => ExtractedThreadItem) => {
        const eid = idsByThread.get(tid);
        if (eid) out.push(make(eid));
      };
      // Details on existing wishes (no duplicate adds)
      addIf("t13", (entryId) => item({ kind: "wish.detail", entryId, id: "w_nav002", text: "Support Cmd+1..5", quote: "support Cmd+1..5" }));
      addIf("t14", (entryId) => item({ kind: "wish.detail", entryId, id: "w_mtg002", text: "Show refusal reasons", quote: "show refusal reasons" }));
      // 6 new wishes placed under matching headings
      addIf("t15", (entryId) => item({ kind: "wish.add", entryId, heading: "Dictation & Voice", text: "Add mic waveform indicator during dictation", requester: "user", status: "open", quote: "mic waveform indicator during dictation" }));
      addIf("t16", (entryId) => item({ kind: "wish.add", entryId, heading: "Dictation & Voice", text: "Filter background keyboard clicks in voice capture", requester: "user", status: "open", quote: "background keyboard clicks in voice capture" }));
      addIf("t17", (entryId) => item({ kind: "wish.add", entryId, heading: "Navigation & Layout", text: "Allow collapsing main sidebar to icons only", requester: "user", status: "open", quote: "collapsing the main sidebar to icons only" }));
      addIf("t18", (entryId) => item({ kind: "wish.add", entryId, heading: "Navigation & Layout", text: "Support side-by-side split view for wishes and threads", requester: "user", status: "open", quote: "side-by-side split view for wishes and threads" }));
      addIf("t19", (entryId) => item({ kind: "wish.add", entryId, heading: "Meetings & Pipeline", text: "Remember speaker names per recurring meeting series", requester: "user", status: "open", quote: "speaker names per recurring meeting series" }));
      addIf("t20", (entryId) => item({ kind: "wish.add", entryId, heading: "Meetings & Pipeline", text: "Export meeting summary to Markdown clipboard", requester: "user", status: "open", quote: "Export meeting summary to Markdown clipboard" }));
      // 3 new wishes with no matching heading (-> ## Unsorted)
      addIf("t21", (entryId) => item({ kind: "wish.add", entryId, heading: null, text: "Encrypt daily state backups before iCloud sync", requester: "user", status: "open", quote: "Encrypt daily state backups" }));
      addIf("t22", (entryId) => item({ kind: "wish.add", entryId, heading: null, text: "Add high-contrast theme for bright sunlight", requester: "user", status: "open", quote: "high-contrast theme for bright sunlight" }));
      addIf("t23", (entryId) => item({ kind: "wish.add", entryId, heading: null, text: "Add JSON output flag to pa health command", requester: "user", status: "open", quote: "JSON output flag to pa health" }));
      // 4 genuine status updates
      addIf("t24", (entryId) => item({ kind: "wish.status", entryId, id: "w_nav001", status: "done", quote: "Merged resizable sidebar widths" }));
      addIf("t25", (entryId) => item({ kind: "wish.status", entryId, id: "w_voice1", status: "done", quote: "Live streaming dictation for Soniox is now implemented" }));
      addIf("t26", (entryId) => item({ kind: "wish.status", entryId, id: "w_nav002", status: "partly", quote: "Implemented Cmd+1..3 for tabs" }));
      addIf("t27", (entryId) => item({ kind: "todo.done", entryId, id: "t_back01", quote: "weekly API log rotation is now configured" }));
      // 2 concrete to-dos
      addIf("t28", (entryId) => item({ kind: "todo.add", entryId, heading: "Backend", text: "Prune stale worktrees on Friday", quote: "prune stale worktrees on Friday" }));
      addIf("t29", (entryId) => item({ kind: "todo.add", entryId, heading: "Backend", text: "Update onboarding README with Bun 1.3 instructions", quote: "update the onboarding README with Bun 1.3" }));
      // 1 hallucinated quote (must be rejected by quote check)
      addIf("t30", (entryId) => item({ kind: "wish.status", entryId, id: "w_mtg001", status: "done", quote: "meeting wishes extraction is completely finished" }));
      // Post-switch live thread message
      addIf("t_live", (entryId) => item({ kind: "wish.add", entryId, heading: "Navigation & Layout", text: "Pin favorite projects at the top", requester: "user", status: "open", quote: "Pin favorite projects at the top" }));
      return { data: schema.parse({ items: out }), providerId: "anthropic", model: "eval" };
    };

    let clock = baseTime + 60 * 60_000;
    const t3Rows: T3ThreadRow[] = [];
    const t3Shows = new Map<string, T3ThreadShow>();
    const chatWishes = createChatWishes({
      db: ws.db,
      registry: ws.registry,
      writer: ws.writer,
      allowedRoots: ws.allowedRoots,
      homeDir: ws.base,
      now: () => clock,
      providers: { complete, untrustedReadyAt: () => 0 },
      t3: {
        listThreads: async () => t3Rows,
        showThread: async (id) => t3Shows.get(id) ?? { thread: {}, messages: [] },
      },
      discover: () => ({ ok: true, projects: [{ projectId: "p1", name: "Large", root }] }),
      manual: {
        list: () => [],
        add: () => "exists",
        remove: () => false,
        admits: () => true,
      },
      config: () => ({ enabled: true, fold_interval_min: 30, exclude_roots: [] }),
    });

    // Batch 1 (first 20 of 30 entries)
    await chatWishes.fold();
    expect(parseCacheEntries(readFileSync(cachePath, "utf8"))).toHaveLength(10);

    // Batch 2 (remaining 10 entries) after interval
    clock += 35 * 60_000;
    await chatWishes.fold();
    expect(readFileSync(cachePath, "utf8")).toBe("");

    // Verify Proof criteria on wishes.md:
    const finalWishesMd = readFileSync(wishesPath, "utf8");
    const parsed = parseWishes(finalWishesMd);
    const bySection = new Map(parsed.sections.map((s) => [s.title, s.wishes]));

    // 1. No false done: w_mtg001 (hallucinated quote) and w_voice2 (brainstorm) and w_mtg002 (explainer) remain NOT done.
    const allWishes = parsed.sections.flatMap((s) => s.wishes);
    expect(allWishes.find((w) => w.id === "w_mtg001")?.status).toBe("open");
    expect(allWishes.find((w) => w.id === "w_voice2")?.status).toBe("partly");
    expect(allWishes.find((w) => w.id === "w_mtg002")?.status).toBe("partly");
    // Genuine status updates applied:
    expect(allWishes.find((w) => w.id === "w_nav001")?.status).toBe("done");
    expect(allWishes.find((w) => w.id === "w_voice1")?.status).toBe("done");
    expect(allWishes.find((w) => w.id === "w_nav002")?.status).toBe("partly");

    // 2. No duplicate adds: original 8 wishes + 9 genuine new wishes = 17 total.
    expect(allWishes).toHaveLength(17);

    // 3. Sensible placement: matching headings got their wishes, unmatched got ## Unsorted.
    expect(bySection.get("Dictation & Voice")?.length).toBe(5);
    expect(bySection.get("Navigation & Layout")?.length).toBe(5);
    expect(bySection.get("Meetings & Pipeline")?.length).toBe(4);
    expect(bySection.get("Unsorted")?.length).toBe(3);

    // 4. Todos updated: t_back01 marked done, 2 new concrete todos added.
    const finalTodosMd = readFileSync(todosPath, "utf8");
    expect(finalTodosMd).toContain("- [x] Rotate API logs weekly <!-- pa id=t_back01 -->");
    expect(finalTodosMd).toContain("Prune stale worktrees on Friday");
    expect(finalTodosMd).toContain("Update onboarding README with Bun 1.3 instructions");

    // 5. Hallucinated quote logged as skipped in activity log.
    const logEntries = readProjectLog(root, ws.allowedRoots(), ws.base);
    expect(logEntries.some((e) => e.event.type === "skipped" && e.event.reason === "quote_not_found")).toBe(true);

    // 6. A new thread message still lands after the switch!
    await chatWishes.capture(); // baseline enabledAt
    clock += 60_000;
    const liveAt = new Date(clock).toISOString();
    t3Rows.push({
      threadId: "t_live",
      projectId: "p1",
      title: "Live Thread",
      status: "running",
      createdAt: liveAt,
      updatedAt: liveAt,
      link: "t3-thread://v2/p1/t_live",
    });
    t3Shows.set("t_live", {
      thread: { status: "running" },
      messages: [{ role: "user", text: "Pin favorite projects at the top please." }],
    });
    expect(await chatWishes.capture()).toBe(1);
    clock += 35 * 60_000;
    await chatWishes.fold();
    const afterLive = parseWishes(readFileSync(wishesPath, "utf8"));
    const pinned = afterLive.sections.find((s) => s.title === "Navigation & Layout")?.wishes.find((w) => w.textMd.includes("Pin favorite projects at the top"));
    expect(pinned).toBeDefined();
    expect(pinned?.source).toBeNull();
    const listed = chatWishes.snapshot().projects.flatMap((p) => p.list.sections.flatMap((s) => s.wishes)).find((w) => w.textMd.includes("Pin favorite projects at the top"));
    expect(listed?.source?.threadId).toBe("t_live");
  }, 30_000);

  test("R1 regressions: crash recovery via inboxEntryId, cache preamble + byte-identical entries, adopted lastStatusTs, intra-batch chaining, title-only quote, HTML block guard, daily cap & meeting yield", async () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "r1-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    const wishesPath = join(root, WISHES_DIR, WISHES_FILE);
    writeFileSync(
      wishesPath,
      [
        "# Chat wishes",
        "",
        "## Core",
        "- ⬜ Adopted wish",
        "",
        "## New",
        "<div>html block",
        "",
      ].join("\n"),
    );
    expect(ws.registry.addToWishes("R1", root)).toBe("ok");
    const regEntry = ws.registry.list().find((e) => e.root === root)!;

    // 1. Adopt wish, then apply status change -> must upsert item_index.lastStatusTs for adopted item!
    const effMap = ws.registry.effectiveMap(regEntry.id, true)!;
    const adopted = adoptWishFile({
      projectRoot: root,
      projectId: regEntry.id,
      allowedRoots: ws.allowedRoots(),
      relPath: effMap.wishes.path,
      absPath: effMap.wishes.absPath!,
      policy: "referenced",
      homeDir: ws.base,
      nextId: () => "w_adopt1",
    });
    expect(adopted.status).toBe("adopted");

    // 2. Intra-batch status chaining (open -> partly -> done) + title-only quote rejection + cross-kind ref rejection + explicit read-only todo file preservation.
    const digest = buildProjectDigest({
      projectId: regEntry.id,
      projectName: "R1",
      effectiveMap: effMap,
      registry: ws.registry,
    });
    const e1: InboxEntry = {
      v: 1, entryId: "e1", kind: "user", threadId: "t1", title: "Work is merged",
      link: "https://app.t3.codes/threads/p1/t1", occurredAt: "2026-12-07T10:00:00.000Z",
      text: "Started implementing adopted wish (halfway there).",
    };
    const e2: InboxEntry = {
      v: 1, entryId: "e2", kind: "final", threadId: "t2", title: "Finished",
      link: "https://app.t3.codes/threads/p1/t2", occurredAt: "2026-12-07T11:00:00.000Z",
      text: "Adopted wish is now completely done and shipped.",
    };
    const validated = validateAndConvertThreadExtraction({
      db: ws.db,
      projectId: regEntry.id,
      entries: [e1, e2],
      lookup: digest.lookup,
      knownIds: new Set(["w_adopt1"]),
      extraction: ThreadExtractionSchema.parse({
        items: [
          // Title-only quote ("Work is merged") must be rejected.
          item({ kind: "wish.status", entryId: "e1", id: "w_adopt1", status: "done", quote: "Work is merged" }),
          // Valid intra-batch chain: e1 open -> partly, then e2 partly -> done.
          item({ kind: "wish.status", entryId: "e1", id: "w_adopt1", status: "partly", quote: "halfway there" }),
          item({ kind: "wish.status", entryId: "e2", id: "w_adopt1", status: "done", quote: "completely done and shipped" }),
          // Explicit read-only / unmapped file must NOT be redirected to todo_target.
          item({ kind: "todo.add", entryId: "e2", ref: "n1", file: "docs/readonly-todos.md", text: "Check docs", quote: "completely done" }),
          // Cross-kind ref (wish.detail referencing todo.add ref n1) must be rejected.
          item({ kind: "wish.detail", entryId: "e2", id: "n1", text: "Wrong kind", quote: "completely done" }),
        ],
      }),
    });
    expect(validated.rejected.map((r) => r.reason)).toEqual(["quote_not_found", "wrong_ref_kind"]);
    expect(validated.batches).toHaveLength(2);
    expect(validated.batches[0]!.items[0]).toMatchObject({ kind: "wish.status", from: "open", status: "partly" });
    expect(validated.batches[1]!.items[0]).toMatchObject({ kind: "wish.status", from: "partly", status: "done" });
    expect(validated.batches[1]!.items[1]).toMatchObject({ kind: "todo.add", file: "docs/readonly-todos.md" });

    for (const b of validated.batches) {
      await ws.writer.storeAndApply({ projectId: regEntry.id, source: b.source, items: b.items, adopt: false });
    }
    expect(readFileSync(wishesPath, "utf8")).toContain("- ✅ Adopted wish <!-- pa id=w_adopt1 -->");
    // Adopted wish now has lastStatusTs = 11:00 in item_index!
    expect(getIndexedItem(ws.db, regEntry.id, "w_adopt1")?.lastStatusTs).toBe("2026-12-07T11:00:00.000Z");

    // 3. Sweeper / writer rejects an older status update (09:00 < 11:00) on that adopted wish.
    const olderRes = await ws.writer.storeAndApply({
      projectId: regEntry.id,
      source: { kind: "thread", threadId: "t_old", occurredAt: "2026-12-07T09:00:00.000Z" },
      items: [{ id: "w_adopt1", kind: "wish.status", file: effMap.wishes.path, from: "done", status: "open" }],
      adopt: false,
    });
    expect(olderRes.results[0]).toMatchObject({ status: "skipped", reason: "older_than_last_status" });
    expect(readFileSync(wishesPath, "utf8")).toContain("- ✅ Adopted wish <!-- pa id=w_adopt1 -->");

    // 4. Wish inserted into ## New ending with <div> HTML block is authenticated via blank-line fallback and visible to parseWishes.
    const htmlAddRes = await ws.writer.storeAndApply({
      projectId: regEntry.id,
      source: { kind: "thread", threadId: "t_html", occurredAt: "2026-12-07T12:00:00.000Z" },
      items: [{ id: "w_html01", kind: "wish.add", file: effMap.wishes.path, heading: "New", text: "Visible after div", status: "open" }],
      adopt: false,
    });
    expect(htmlAddRes.results[0]).toMatchObject({ status: "applied" });
    expect(parseWishes(readFileSync(wishesPath, "utf8")).sections.flatMap((s) => s.wishes).some((w) => w.id === "w_html01")).toBe(true);

    // 5. Cache preamble + two byte-identical entries: trimming 1st does not suppress 2nd, and preamble is preserved!
    const cachePath = join(root, WISHES_DIR, CACHE_FILE);
    const dupSlice = formatCacheEntry({
      kind: "user", threadId: "t_dup", title: "Dup", link: null,
      occurredAt: "2026-12-07T12:30:00.000Z", text: "Identical request body",
    });
    writeFileSync(cachePath, `preserved preamble\n${dupSlice}${dupSlice}`);
    const freshMap = ws.registry.effectiveMap(regEntry.id, true)!;
    const beforeDup = readPendingInboxEntries(ws.db, regEntry.id, { ...freshMap.inbox, path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false }, root, ws.allowedRoots(), ws.base);
    expect(beforeDup.entries).toHaveLength(2);

    // 6. Meeting yield & daily cap gate scheduled thread extraction without touching provider.
    let providerCalls = 0;
    let meetingActive = true;
    const cw = createChatWishes({
      db: ws.db,
      registry: ws.registry,
      writer: ws.writer,
      allowedRoots: ws.allowedRoots,
      homeDir: ws.base,
      yieldForMeeting: () => meetingActive,
      dailyCap: 0,
      now: () => Date.parse("2026-12-07T13:00:00.000Z"),
      providers: {
        untrustedReadyAt: () => 0,
        complete: async (_t, _p, s) => {
          providerCalls++;
          return { data: s.parse({ items: [] }), providerId: "anthropic", model: "m" };
        },
      },
      t3: { listThreads: async () => [], showThread: async () => ({ thread: {}, messages: [] }) },
      discover: () => ({ ok: true, projects: [{ projectId: "p1", name: "R1", root }] }),
      manual: { list: () => [], add: () => "exists", remove: () => false, admits: () => true },
      config: () => ({ enabled: true, fold_interval_min: 30, exclude_roots: [] }),
    });
    await cw.fold();
    expect(providerCalls).toBe(0);
    meetingActive = false;
    await cw.fold();
    expect(providerCalls).toBe(0); // blocked by dailyCap: 0
  }, 20_000);

  test("R2 regressions: crash between cache trim and trimmed_at on byte-identical entries, out-of-order legacy cache n1 chaining, pre-edit backup of custom wishes, and tracked inbox protection", async () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "r2-proj");
    makeRoot(root, { git: true });
    mkdirSync(join(root, "docs", "history"), { recursive: true });
    writeFileSync(join(root, "docs", "wishes.md"), "# Wishes\n\n## Core\n- ⬜ Keep me\n- ⬜ Delete me\n");
    writeFileSync(join(root, "docs", "history", "wishes-roadmap.md"), "user maintained roadmap\n");
    const trackedInbox = join(root, "docs", "inbox.md");
    const dupSlice = formatCacheEntry({
      kind: "user", threadId: "t_dup", title: "Dup", link: null,
      occurredAt: "2026-12-07T12:00:00.000Z", text: "Byte identical request",
    });
    writeFileSync(trackedInbox, `preamble\n${dupSlice}${dupSlice}`);
    Bun.spawnSync(["git", "-C", root, "add", "docs/inbox.md"], { stdout: "ignore", stderr: "ignore" });
    Bun.spawnSync(["git", "-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "track inbox"], { stdout: "ignore", stderr: "ignore" });

    // Point config.yaml at custom docs/wishes.md and tracked docs/inbox.md
    mkdirSync(join(root, PA_DIR), { recursive: true });
    writeFileSync(join(root, PA_DIR, "config.yaml"), "map:\n  wishes: docs/wishes.md\n  inbox: docs/inbox.md\n");
    expect(ws.registry.addToWishes("R2", root)).toBe("ok");
    const regEntry = ws.registry.list().find((e) => e.root === root)!;
    const effMap = ws.registry.effectiveMap(regEntry.id, true)!;

    // 1. Pre-edit backup of custom docs/wishes.md must capture PRE-edit content (still containing "Delete me") and never touch docs/history/wishes-roadmap.md.
    const cw = createChatWishes({
      db: ws.db,
      registry: ws.registry,
      writer: ws.writer,
      allowedRoots: ws.allowedRoots,
      homeDir: ws.base,
      now: () => Date.parse("2026-12-07T14:00:00.000Z"),
      providers: {
        untrustedReadyAt: () => 0,
        complete: async (_t, p, s) => {
          const eid = /^### Entry (\S+)/m.exec(p)?.[1] ?? "missing";
          return { data: s.parse({ items: [item({ kind: "wish.add", entryId: eid, text: "From tracked inbox", requester: "user", status: "open", quote: "Byte identical request" })] }), providerId: "anthropic", model: "m" };
        },
      },
      t3: { listThreads: async () => [], showThread: async () => ({ thread: {}, messages: [] }) },
      discover: () => ({ ok: true, projects: [{ projectId: "p1", name: "R2", root }] }),
      manual: { list: () => [], add: () => "exists", remove: () => false, admits: () => true },
      config: () => ({ enabled: true, fold_interval_min: 30, exclude_roots: [] }),
    });
    const rev = cw.snapshot().projects[0]!.list.revision;
    expect(cw.beginEdit(root, "s1")).toBe("ok");
    expect(cw.editWish(root, "s1", rev, { type: "delete", line: 5, textMd: "Delete me" })).toBe("ok");
    expect(cw.endEdit(root, "s1")).toBe("ok");
    expect(readFileSync(join(root, "docs", "wishes.md"), "utf8")).not.toContain("Delete me");
    expect(readFileSync(join(root, "docs", "history", "wishes-roadmap.md"), "utf8")).toBe("user maintained roadmap\n");
    const paHistDir = join(root, PA_DIR, "history");
    const batches = readdirSync(paHistDir).filter((f) => f.startsWith("batch-"));
    expect(batches.length).toBeGreaterThan(0);
    const histFiles = readdirSync(join(paHistDir, batches[0]!)).filter((f) => f.endsWith(".md"));
    expect(histFiles.length).toBeGreaterThan(0);
    expect(readFileSync(join(paHistDir, batches[0]!, histFiles[0]!), "utf8")).toContain("Delete me");

    // 2. Folding against a Git-tracked external inbox must NOT truncate/modify docs/inbox.md on disk!
    const beforeTracked = readFileSync(trackedInbox, "utf8");
    await cw.fold();
    expect(readFileSync(trackedInbox, "utf8")).toBe(beforeTracked);

    // 3. Crash between trimAckedCachePrefix and markInboxEntriesTrimmed on two byte-identical entries must NOT hide the surviving copy.
    const localCache = join(root, WISHES_DIR, CACHE_FILE);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    writeFileSync(localCache, `preamble\n${dupSlice}${dupSlice}`);
    const parsedTwo = parseCacheEntries(readFileSync(localCache, "utf8"));
    expect(parsedTwo).toHaveLength(2);
    const firstOnly = [parsedTwo[0]!];
    const baseCounts = cacheBaseHashCounts(parsedTwo);
    const preCounts = new Map(firstOnly.map((e) => [e.entryId, baseCounts.get(e.entryId.replace(/_\d+$/, "")) ?? 1]));
    ackInboxEntries(ws.db, "proj-crash", [firstOnly[0]!.entryId], Date.now(), preCounts);
    const trimRes = trimAckedCachePrefix(localCache, getAckedEntryIds(ws.db, "proj-crash", true), firstOnly);
    expect(trimRes.ok).toBe(true);
    // Simulate crash BEFORE markInboxEntriesTrimmed: file has 1 copy left, preamble intact, and surviving copy is still pending!
    expect(readFileSync(localCache, "utf8")).toBe(`preamble\n${dupSlice}`);
    const afterCrash = readPendingInboxEntries(
      ws.db,
      "proj-crash",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: localCache, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    expect(afterCrash.entries).toHaveLength(1);

    // 4. Live/incremental sync of a repeated stored event resets trimmed_at = NULL so a crash before ackInboxEntries does not re-extract.
    markInboxEntriesTrimmed(ws.db, regEntry.id, [firstOnly[0]!.entryId], Date.now());
    appendLogEvents(root, regEntry.id, ws.allowedRoots(), [{
      v: 1,
      eventId: "ev-repeat-1",
      type: "stored",
      ts: "2026-12-07T15:00:00.000Z",
      source: { kind: "thread", threadId: "t_dup", inboxEntryId: firstOnly[0]!.entryId, occurredAt: "2026-12-07T15:00:00.000Z" },
      items: [],
    }], ws.base);
    syncProjectLogToIndex(ws.db, regEntry.id, root, ws.allowedRoots(), ws.base, Date.now());
    expect(getAckedEntryIds(ws.db, regEntry.id, true).has(firstOnly[0]!.entryId)).toBe(true);

    // 5. Out-of-order legacy cache (11:00 completion placed above 10:00 creation) chains n1 cleanly.
    const digest = buildProjectDigest({ projectId: regEntry.id, projectName: "R2", effectiveMap: effMap, registry: ws.registry });
    const laterFirst: InboxEntry = {
      v: 1, entryId: "e_later", kind: "final", threadId: "t_c", title: "Done", link: null,
      occurredAt: "2026-12-07T11:00:00.000Z", text: "Finished the new export widget.",
    };
    const earlierSecond: InboxEntry = {
      v: 1, entryId: "e_early", kind: "user", threadId: "t_c", title: "Ask", link: null,
      occurredAt: "2026-12-07T10:00:00.000Z", text: "Please build the new export widget.",
    };
    const chained = validateAndConvertThreadExtraction({
      db: ws.db,
      projectId: regEntry.id,
      entries: [laterFirst, earlierSecond],
      lookup: digest.lookup,
      knownIds: new Set(),
      extraction: ThreadExtractionSchema.parse({
        items: [
          item({ kind: "wish.status", entryId: "e_later", id: "n1", status: "done", quote: "Finished the new export widget" }),
          item({ kind: "wish.add", entryId: "e_early", ref: "n1", text: "Build the new export widget", requester: "user", status: "open", quote: "build the new export widget" }),
        ],
      }),
    });
    expect(chained.rejected).toHaveLength(0);
    expect(chained.batches).toHaveLength(2);
    expect(chained.batches[0]!.entry.entryId).toBe("e_early");
    expect(chained.batches[1]!.entry.entryId).toBe("e_later");
    expect(chained.batches[1]!.items[0]).toMatchObject({ kind: "wish.status", from: "open", status: "done" });
  }, 20_000);

  test("R3 regressions: 3 byte-identical copies after crash never misattribute trimmed IDs, invalid timestamp comparator is transitive, and chronological sort runs before 20-entry batch cap", () => {
    const ws = makeWorkspace();
    const root = join(ws.projectsRoot, "r3-proj");
    makeRoot(root);
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    const cachePath = join(root, WISHES_DIR, CACHE_FILE);
    const dupSlice = formatCacheEntry({
      kind: "user", threadId: "t_dup", title: "Dup", link: null,
      occurredAt: "2026-12-07T12:00:00.000Z", text: "Three identical copies",
    });
    writeFileSync(cachePath, `${dupSlice}${dupSlice}${dupSlice}`);
    const parsedThree = parseCacheEntries(readFileSync(cachePath, "utf8"));
    expect(parsedThree.map((e) => e.entryId)).toHaveLength(3);
    const [first, second, third] = parsedThree;

    // Simulate crash after 1st copy was acked (untrimmed), then retry processes 2nd copy and trims leading acked prefix.
    const counts = cacheBaseHashCounts(parsedThree);
    const base = first!.entryId.replace(/_\d+$/, "");
    ackInboxEntries(ws.db, "proj-r3", [first!.entryId], Date.now(), new Map([[first!.entryId, counts.get(base)!]]));
    ackInboxEntries(ws.db, "proj-r3", [second!.entryId], Date.now(), new Map([[second!.entryId, counts.get(base)!]]));
    const trimRes = trimAckedCachePrefix(cachePath, getAckedEntryIds(ws.db, "proj-r3", true), [second!]);
    expect(trimRes.ok).toBe(true);
    expect(trimRes.trimmedIds).toEqual([first!.entryId, second!.entryId]);
    markInboxEntriesTrimmed(ws.db, "proj-r3", trimRes.trimmedIds, Date.now());

    // Third copy survives in cache.md and is visible as pending!
    const remaining = readPendingInboxEntries(
      ws.db,
      "proj-r3",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    expect(remaining.entries).toHaveLength(1);
    expect(remaining.entries[0]!.rawSlice).toBe(third!.rawSlice);

    // Invalid timestamp between 11:00 completion and 10:00 creation sorts strictly (10:00, 11:00, invalid) and chains n1.
    const eLater: InboxEntry = { v: 1, entryId: "e_11", kind: "final", threadId: "t", title: "T", link: null, occurredAt: "2026-12-07T11:00:00.000Z", text: "Completed widget." };
    const eInvalid: InboxEntry = { v: 1, entryId: "e_bad", kind: "user", threadId: "t", title: "T", link: null, occurredAt: "not-a-date", text: "Misc note." };
    const eEarly: InboxEntry = { v: 1, entryId: "e_10", kind: "user", threadId: "t", title: "T", link: null, occurredAt: "2026-12-07T10:00:00.000Z", text: "Create widget." };
    const lookup = {
      wishesRelPath: `${WISHES_DIR}/${WISHES_FILE}`,
      wishesWritable: true,
      todoTargetRelPath: ".todos/README.md",
      todoTargetWritable: true,
      timelineRelPath: ".meetings/timeline.md",
      timelineWritable: true,
      writableTodoFiles: new Set([".todos/README.md"]),
      wishStatusById: new Map(),
      todoDoneById: new Map(),
      fileById: new Map(),
      setAsideTitles: new Set<string>(),
    };
    const res = validateAndConvertThreadExtraction({
      db: ws.db,
      projectId: "proj-r3",
      entries: [eLater, eInvalid, eEarly],
      lookup,
      knownIds: new Set(),
      extraction: ThreadExtractionSchema.parse({
        items: [
          item({ kind: "wish.status", entryId: "e_11", id: "n1", status: "done", quote: "Completed widget" }),
          item({ kind: "wish.add", entryId: "e_10", ref: "n1", text: "Widget", requester: "user", status: "open", quote: "Create widget" }),
        ],
      }),
    });
    expect(res.rejected).toHaveLength(0);
    expect(res.batches.map((b) => b.entry.entryId)).toEqual(["e_10", "e_11"]);

    // Position 21 with earliest timestamp is included in the first 20-entry batch!
    const twentyOne = [
      ...Array.from({ length: 20 }, (_, i) =>
        formatCacheEntry({
          kind: "user", threadId: `t_${i}`, title: `T${i}`, link: null,
          occurredAt: new Date(Date.parse("2026-12-07T11:00:00.000Z") + i * 60_000).toISOString(),
          text: `Later entry ${i}`,
        }),
      ),
      formatCacheEntry({
        kind: "user", threadId: "t_earliest", title: "Earliest", link: null,
        occurredAt: "2026-12-07T09:00:00.000Z",
        text: "Earliest entry at position 21",
      }),
    ].join("");
    writeFileSync(cachePath, twentyOne);
    const pending21 = readPendingInboxEntries(
      ws.db,
      "proj-r3-21",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    const batch20 = selectInboxBatch(pending21.entries, 40_000, 20);
    expect(batch20).toHaveLength(20);
    expect(batch20[0]!.threadId).toBe("t_earliest");

    // R4 regression: two byte-identical oldest copies at positions 1 and 21 with an unprocessed entry between them;
    // trimming position 1 shifts position 21's untrimmed ack ordinal so the 2nd fold never re-extracts it.
    const oldestDup = formatCacheEntry({
      kind: "user", threadId: "t_dup_oldest", title: "Oldest Dup", link: null,
      occurredAt: "2026-12-07T08:00:00.000Z", text: "Duplicate oldest entry",
    });
    const middleLatest = formatCacheEntry({
      kind: "user", threadId: "t_middle_latest", title: "Middle Latest", link: null,
      occurredAt: "2026-12-07T20:00:00.000Z", text: "Unprocessed middle entry",
    });
    const middleEighteen = Array.from({ length: 18 }, (_, i) =>
      formatCacheEntry({
        kind: "user", threadId: `t_mid_${i}`, title: `Mid ${i}`, link: null,
        occurredAt: new Date(Date.parse("2026-12-07T09:00:00.000Z") + i * 60_000).toISOString(),
        text: `Middle entry ${i}`,
      }),
    ).join("");
    writeFileSync(cachePath, `${oldestDup}${middleLatest}${middleEighteen}${oldestDup}`);
    const p1 = readPendingInboxEntries(
      ws.db,
      "proj-r4-shift",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    const b1 = selectInboxBatch(p1.entries, 40_000, 20);
    expect(b1).toHaveLength(20);
    expect(b1.some((e) => e.threadId === "t_middle_latest")).toBe(false);
    const b1Counts = cacheBaseHashCounts(parseCacheEntries(readFileSync(cachePath, "utf8")));
    ackInboxEntries(
      ws.db,
      "proj-r4-shift",
      b1.map((e) => e.entryId),
      Date.now(),
      new Map(b1.map((e) => [e.entryId, b1Counts.get(e.entryId.replace(/_\d+$/, "")) ?? 1])),
    );
    const trim1 = trimAckedCachePrefix(cachePath, getAckedEntryIds(ws.db, "proj-r4-shift", true), b1);
    expect(trim1.ok).toBe(true);
    expect(trim1.trimmedIds).toHaveLength(1);
    markInboxEntriesTrimmed(ws.db, "proj-r4-shift", trim1.trimmedIds, Date.now(), trim1.remainingCounts);

    // Next pending read must see ONLY `t_middle_latest`, NOT the surviving already-processed copy of `oldestDup`!
    const p2 = readPendingInboxEntries(
      ws.db,
      "proj-r4-shift",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    expect(p2.entries.map((e) => e.threadId)).toEqual(["t_middle_latest"]);

    // R5 regressions: all-digit 16-hex hash is never mistaken for an ordinal, and crash before markInboxEntriesTrimmed preserves surviving duplicate ack!
    expect(parseOrdinalId("cache_0905238986278424")).toEqual({ base: "cache_0905238986278424", ordinal: 1 });
    expect(parseOrdinalId("cache_0905238986278424_2")).toEqual({ base: "cache_0905238986278424", ordinal: 2 });

    writeFileSync(cachePath, `${oldestDup}${middleLatest}${middleEighteen}${oldestDup}`);
    const pCrash = readPendingInboxEntries(
      ws.db,
      "proj-r5-crash",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    const bCrash = selectInboxBatch(pCrash.entries, 40_000, 20);
    const crashCounts = cacheBaseHashCounts(parseCacheEntries(readFileSync(cachePath, "utf8")));
    ackInboxEntries(
      ws.db,
      "proj-r5-crash",
      bCrash.map((e) => e.entryId),
      Date.now(),
      new Map(bCrash.map((e) => [e.entryId, crashCounts.get(parseOrdinalId(e.entryId).base) ?? 1])),
    );
    // Trim on disk, then simulate crash BEFORE markInboxEntriesTrimmed!
    const trimCrash = trimAckedCachePrefix(cachePath, getAckedEntryIds(ws.db, "proj-r5-crash", true), bCrash);
    expect(trimCrash.ok).toBe(true);
    const recovered = readPendingInboxEntries(
      ws.db,
      "proj-r5-crash",
      { kind: "inbox", path: `${WISHES_DIR}/${CACHE_FILE}`, absPath: cachePath, valid: true, readOnly: false, reason: null },
      root,
      ws.allowedRoots(),
      ws.base,
    );
    expect(recovered.entries.map((e) => e.threadId)).toEqual(["t_middle_latest"]);
  });
});
