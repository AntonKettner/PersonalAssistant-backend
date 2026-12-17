import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { CACHE_FILE, createChatWishes, firstEntries, WISHES_DIR, WISHES_FILE, type WishesDiscovery } from "../src/automations/chatWishes";
import { applyWishEdit, type WishEdit, WishEditError } from "../src/automations/wishesEdit";
import { buildThreadExtractionPrompt, type ExtractedThreadItem } from "../src/core/extractThreads";
import { ITEM_TEXT_RULES } from "../src/core/itemText";
import { type Complete, ProviderError } from "../src/core/providers";
import * as safety from "../src/core/safety";
import { getKv, openState, setKv } from "../src/core/state";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

// Retries `check` until it passes, then checks again after a pause so a stray detached merge still shows up.
async function eventually(check: () => void) {
  for (let attempt = 0; ; attempt++) {
    try {
      check();
      break;
    } catch (error) {
      if (attempt >= 400) throw error;
      await Bun.sleep(5);
    }
  }
  await Bun.sleep(20);
  check();
}

function manualStore() {
  const added: { name: string; root: string }[] = [];
  return {
    list: () => added,
    add: (name: string, root: string) => added.some((item) => item.root === root) ? "exists" as const : (added.push({ name, root }), "ok" as const),
    remove: (root: string) => added.splice(added.findIndex((item) => item.root === root), 1).length > 0,
    admits: () => true,
  };
}
function extractFirstEntry(prompt: string): { entryId: string; quote: string } {
  const idMatch = /### Entry (\S+)\nTime: [^\n]+\n([^\n]+)/.exec(prompt);
  return { entryId: idMatch?.[1] ?? "cache_missing", quote: (idMatch?.[2] ?? "folded").trim() };
}

function wishAddItem(prompt: string, text: string, heading: string | null = null): ExtractedThreadItem {
  const { entryId, quote } = extractFirstEntry(prompt);
  return {
    kind: "wish.add",
    entryId,
    quote,
    ref: null,
    id: null,
    file: null,
    heading,
    text,
    status: "open",
    requester: "user",
    owner: null,
    due: null,
    waiting_for_user: null,
    wish_ids: null,
    coverage: null,
    category: null,
  };
}

// Only tests that assert Git behavior pass `git: true`; every write into a Git repo costs several git spawns.
function setup(options: { git?: boolean; reply?: (prompt: string) => ExtractedThreadItem[] | string; enabled?: boolean; untrustedReadyAt?: () => number; intervalMin?: number } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pa-wishes-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  if (options.git) Bun.spawnSync(["git", "init", "-q", root], { stdout: "ignore", stderr: "ignore" });
  const db = openState(dir);
  cleanups.push(() => db.close());
  let clock = Date.parse("2026-11-30T10:00:00Z");
  const rows: T3ThreadRow[] = [];
  const shows = new Map<string, T3ThreadShow>();
  const prompts: string[] = [];
  const complete: Complete = async (_task, prompt, schema, _deadline, feature) => {
    expect(feature).toBe("automation:chatWishes");
    prompts.push(prompt);
    const raw = options.reply?.(prompt);
    const items = Array.isArray(raw) ? raw : [wishAddItem(prompt, typeof raw === "string" ? raw : "folded")];
    return { data: schema.parse({ items }), providerId: "anthropic", model: "m" };
  };
  let discoveries = 0;
  let discoveryFails = false;
  const discover: WishesDiscovery = () => {
    discoveries++;
    if (discoveryFails) return { ok: false, reason: "t3_discovery" };
    return { ok: true, projects: [{ projectId: "p1", name: "Project One", root }] };
  };
  const logs: string[] = [];
  let model: Complete = complete;
  const wishes = createChatWishes({
    db, providers: { complete: (...args) => model(...args), untrustedReadyAt: options.untrustedReadyAt ?? (() => 0) }, now: () => clock, log: (code) => logs.push(code),
    t3: { listThreads: async () => rows, showThread: async (id) => shows.get(id) ?? { thread: {}, messages: [] } },
    discover,
    manual: manualStore(),
    config: () => ({ enabled: options.enabled ?? true, fold_interval_min: options.intervalMin ?? 30, exclude_roots: [] }),
  });
  const thread = (id: string, updatedAt: string, status: string, messages: T3ThreadShow["messages"], createdAt = updatedAt, title = `Thread ${id}`) => {
    const row = { threadId: id, projectId: "p1", title, status, createdAt, updatedAt, link: `t3-thread://v2/p1/${id}` };
    const index = rows.findIndex((r) => r.threadId === id);
    if (index >= 0) rows[index] = row;
    else rows.push(row);
    shows.set(id, { thread: { status }, messages });
  };
  const cachePath = join(root, WISHES_DIR, CACHE_FILE);
  const age = (ms: number) => {
    clock += ms;
    if (existsSync(cachePath)) utimesSync(cachePath, new Date(clock - ms), new Date(clock - ms));
  };
  return {
    root, wishes, thread, prompts, cachePath, age, logs, db, complete, setComplete: (next: Complete) => { model = next; }, discoveries: () => discoveries, project: () => wishes.snapshot().projects[0],
    mergeKey: `automations.chat_wishes.merge.${root}`, foldKey: `automations.chat_wishes.fold.${root}`,
    recoveryKey: `automations.chat_wishes.recovery.${root}`,
    setEnabled: (value: boolean) => { options.enabled = value; }, tick: (ms: number) => { clock += ms; },
    failDiscovery: (value: boolean) => { discoveryFails = value; },
  };
}

describe("chat wishes automation", () => {
  test("old threads are baselined, new messages and final answers are cached once", async () => {
    const t = setup({ git: true });
    t.thread("old", "2026-11-29T10:00:00Z", "completed", [{ role: "user", text: "old wish" }, { role: "assistant", text: "old answer" }]);
    expect(await t.wishes.capture()).toBe(0);
    expect(existsSync(t.cachePath)).toBe(false);

    t.thread("old", "2026-11-30T10:05:00Z", "running", [{ role: "user", text: "old wish" }, { role: "assistant", text: "old answer" }, { role: "user", text: "add dark mode" }]);
    await t.wishes.capture();
    t.thread("old", "2026-11-30T10:06:00Z", "completed", [{ role: "user", text: "old wish" }, { role: "assistant", text: "old answer" }, { role: "user", text: "add dark mode" }, { role: "assistant", text: "Dark mode added." }]);
    await t.wishes.capture();
    await t.wishes.capture();

    const cache = readFileSync(t.cachePath, "utf8");
    expect(cache.match(/add dark mode/g)?.length).toBe(1);
    expect(cache.match(/Dark mode added\./g)?.length).toBe(1);
    expect(cache).not.toContain("old wish");
    expect(cache).toContain("(old) · <t3-thread://v2/p1/old>");
    expect(readFileSync(join(t.root, ".git", "info", "exclude"), "utf8")).toContain(`${WISHES_DIR}/`);
  });

  test("a thread created after enabling contributes every request; an older one first seen active only its newest", async () => {
    const t = setup();
    await t.wishes.capture();
    const messages = [{ role: "user", text: "first" }, { role: "assistant", text: "a" }, { role: "user", text: "second" }, { role: "assistant", text: "done" }];
    t.thread("new", "2026-11-30T10:10:00Z", "completed", messages);
    t.thread("older", "2026-11-30T10:10:00Z", "running", messages.map((m) => ({ ...m, text: `older ${m.text}` })), "2026-11-20T10:00:00Z");
    await t.wishes.capture();
    const cache = readFileSync(t.cachePath, "utf8");
    expect(cache).toContain("first");
    expect(cache).toContain("second");
    expect(cache).toContain("done");
    expect(cache).toContain("older second");
    expect(cache).not.toContain("older first");
  });

  test("a symlinked .chat-wishes is never written through", async () => {
    const t = setup();
    const elsewhere = join(t.root, "..", "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(t.root, WISHES_DIR));
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "x" }]);
    await t.wishes.capture();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("a project root swapped for a symlink is never written through, and its new messages wait until the folder is real again", async () => {
    const t = setup();
    await t.wishes.capture();
    const real = `${t.root}-real`;
    renameSync(t.root, real);
    symlinkSync(real, t.root);
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "swapped" }]);
    await t.wishes.capture();
    expect(existsSync(join(real, WISHES_DIR))).toBe(false);
    rmSync(t.root);
    renameSync(real, t.root);
    await t.wishes.capture();
    expect(readFileSync(t.cachePath, "utf8")).toContain("swapped");
  });

  test("a manual project swapped for a symlink returns an unreadable stub without reading disk and stays removable", () => {
    const t = setup();
    const extra = join(t.root, "extra");
    mkdirSync(join(extra, WISHES_DIR), { recursive: true });
    writeFileSync(join(extra, WISHES_DIR, WISHES_FILE), "# Chat wishes\n\n- ⬜ secret\n");
    expect(t.wishes.addProject("Extra", extra)).toBe("ok");
    const real = `${extra}-real`;
    renameSync(extra, real);
    symlinkSync(real, extra);
    const view = t.wishes.snapshot().projects.find(({ root }) => root === extra);
    expect(view).toMatchObject({ manual: true, eligible: false, list: { state: "unreadable", counts: { open: 0 } }, health: "problem" });
    expect(t.wishes.removeProject(extra)).toBe(true);
  });

  test("a concurrent hand edit survives extraction, and turning off during a fold publishes nothing", async () => {
    let during = () => {};
    const t = setup({ reply: (prompt) => { during(); return [wishAddItem(prompt, "from the model")]; } });
    const wishesPath = join(t.root, WISHES_DIR, WISHES_FILE);
    mkdirSync(join(t.root, WISHES_DIR), { recursive: true });
    writeFileSync(wishesPath, "# Chat wishes\n");
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "first request" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    during = () => writeFileSync(wishesPath, "# Chat wishes\n\n- ✅ edited by hand\n");
    await t.wishes.fold();
    expect(readFileSync(wishesPath, "utf8")).toContain("edited by hand");
    expect(readFileSync(wishesPath, "utf8")).toContain("from the model");

    t.thread("new", "2026-11-30T10:20:00Z", "running", [{ role: "user", text: "first request" }, { role: "user", text: "second request" }]);
    await t.wishes.capture();
    t.tick(30 * 60_000);
    t.age(3 * 60_000);
    during = () => t.setEnabled(false);
    await t.wishes.fold();
    expect(readFileSync(wishesPath, "utf8")).toContain("edited by hand");
    expect(readFileSync(t.cachePath, "utf8")).toContain("second request");
    expect(t.project()?.merge).toMatchObject({ result: "skipped", reason: "disabled" });
  });

  test("a long backlog is folded in bounded batches of whole entries", () => {
    const mark = "\n<!-- chat-wishes entry -->\n";
    const entries = Array.from({ length: 40 }, (_, i) => `${mark}## e${i}\n\n${"y".repeat(1400)}\n## Acceptance criteria\n${"z".repeat(1400)}\n`).join("");
    const batch = firstEntries(entries);
    expect(batch.length).toBeLessThanOrEqual(60_000);
    expect(entries.startsWith(batch)).toBe(true);
    expect(entries.slice(batch.length).startsWith(mark)).toBe(true);
  });

  test("a message quoting the entry mark can't split a batch", async () => {
    const t = setup();
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "see\n<!-- chat-wishes entry -->\n## not an entry" }]);
    await t.wishes.capture();
    t.thread("titled", "2026-11-30T10:11:00Z", "running", [{ role: "user", text: "y" }], undefined, "a\n<!-- chat-wishes entry -->\n## title");
    await t.wishes.capture();
    expect(readFileSync(t.cachePath, "utf8").match(/\n<!-- chat-wishes entry -->\n/g)?.length).toBe(2);
  });

  test("fold waits for a quiet cache, extracts wishes into the list, and empties the cache", async () => {
    const t = setup({ reply: (prompt) => [wishAddItem(prompt, "add dark mode")] });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "add dark mode" }]);
    await t.wishes.capture();
    await t.wishes.fold();
    expect(t.prompts.length).toBe(0);
    expect(t.project()?.merge).toMatchObject({ result: null, reason: null, lastAttemptAt: null, lastSuccessAt: null });
    expect(getKv(t.db, t.mergeKey)).toBeNull();

    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.prompts[0]).toContain("add dark mode");
    expect(t.prompts[0]).toContain("<project_digest>");
    expect(t.project()?.merge).toEqual({
      running: false, lastAttemptAt: "2026-11-30T10:03:00.000Z", lastSuccessAt: "2026-11-30T10:03:00.000Z",
      result: "folded", reason: null, consecutiveFailures: 0, nextEligibleAt: null,
    });
    expect(JSON.parse(getKv(t.db, t.mergeKey) ?? "{}")).not.toHaveProperty("nextEligibleAt");
    expect(JSON.parse(getKv(t.db, t.mergeKey) ?? "{}")).not.toHaveProperty("providerReadyAt");
    expect(readFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "utf8")).toContain("add dark mode");
    expect(readFileSync(t.cachePath, "utf8")).toBe("");
    const saved = getKv(t.db, t.mergeKey);
    await t.wishes.fold();
    expect(getKv(t.db, t.mergeKey)).toBe(saved);

    t.thread("new", "2026-11-30T10:20:00Z", "running", [{ role: "user", text: "add dark mode" }, { role: "user", text: "and a light one" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.prompts.length).toBe(1);
    expect(t.project()?.merge).toMatchObject({ result: "folded", reason: null, nextEligibleAt: "2026-11-30T10:33:00.000Z" });
    expect(getKv(t.db, t.mergeKey)).toBe(saved);
    t.tick(30 * 60_000);
    await t.wishes.fold();
    expect(t.prompts.length).toBe(2);
    expect(readFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "utf8")).toContain("add dark mode");
  });

  test("a busy cache folds once the oldest entry reaches the interval", async () => {
    const t = setup();
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "oldest" }]);
    await t.wishes.capture();
    t.tick(31 * 60_000);
    t.age(0);
    await t.wishes.fold();
    expect(readFileSync(t.cachePath, "utf8")).toBe("");
  });

  test("scheduled folds wait for the provider chain without starting the project's attempt interval", async () => {
    let readyAt = Date.parse("2026-11-30T10:05:00Z");
    const t = setup({ untrustedReadyAt: () => readyAt });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.prompts).toHaveLength(0);
    expect(t.project()).toMatchObject({
      merge: { result: null, reason: null, consecutiveFailures: 0, lastAttemptAt: null, nextEligibleAt: "2026-11-30T10:05:00.000Z" },
      health: "queued",
    });
    expect(getKv(t.db, t.foldKey)).toBeNull();
    expect(getKv(t.db, t.mergeKey)).toBeNull();
    expect(t.wishes.requestFold(t.root)).toBe("cooldown");
    readyAt = 0;
    expect(t.project()?.merge.nextEligibleAt).toBe("2026-11-30T10:02:00.000Z");
    await t.wishes.fold();
    expect(readFileSync(t.cachePath, "utf8")).toBe("");
  });

  test("a provider that enters cooldown before the call leaves merge status untouched", async () => {
    let readyAt = 0;
    const t = setup({
      untrustedReadyAt: () => readyAt,
      reply: () => {
        readyAt = Date.parse("2026-11-30T10:15:00Z");
        throw new ProviderError("cooldown", readyAt);
      },
    });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.prompts).toHaveLength(1);
    expect(t.project()?.merge).toMatchObject({
      result: null, reason: null, consecutiveFailures: 0, lastAttemptAt: null, nextEligibleAt: "2026-11-30T10:15:00.000Z",
    });
    expect(getKv(t.db, t.foldKey)).toBeNull();
    expect(getKv(t.db, t.mergeKey)).toBeNull();
  });

  test("one provider's retry time does not hold up a ready chain after the project interval", async () => {
    let first = true;
    const t = setup({ reply: () => {
      if (first) {
        first = false;
        throw new ProviderError("quota", Date.parse("2026-11-30T18:00:00Z"));
      }
      return "# Chat wishes\n\n- ⬜ folded\n";
    } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({
      result: "failed", reason: "provider", consecutiveFailures: 1, nextEligibleAt: "2026-11-30T10:33:00.000Z",
    });
    await t.wishes.fold();
    expect(t.prompts).toHaveLength(1);
    t.tick(30 * 60_000);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: "folded", consecutiveFailures: 0 });
    expect(t.prompts).toHaveLength(2);
  });

  test("an extraction with no valid quotes leaves the existing list untouched and logs skipped", async () => {
    const t = setup({
      reply: (prompt) => [{
        ...wishAddItem(prompt, "hallucinated wish"),
        quote: "this quote is not in the entry",
      }],
    });
    mkdirSync(join(t.root, WISHES_DIR), { recursive: true });
    writeFileSync(join(t.root, WISHES_DIR, WISHES_FILE), `# Chat wishes\n\n${"- ⬜ item\n".repeat(5)}`);
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "actual user message" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    const after = readFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "utf8");
    expect(after).toContain("- ⬜ item");
    expect(after).not.toContain("hallucinated wish");
  });

  test("a changed cache prefix is a retryable conflict and an appended suffix survives a successful retry", async () => {
    const replacement = "\n<!-- chat-wishes entry -->\n## 2026-11-30T10:02:00Z · User message · Fixture\n\nreplacement\n";
    const suffix = replacement.replace("replacement", "later");
    let changeCache = () => {};
    const t = setup({ reply: () => { changeCache(); return "# Chat wishes\n\n- ⬜ folded\n"; } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "secret fixture text" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    changeCache = () => writeFileSync(t.cachePath, replacement);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: "conflict", reason: "conflict", consecutiveFailures: 1, lastSuccessAt: null });
    expect(readFileSync(t.cachePath, "utf8")).toBe(replacement);
    expect(existsSync(join(t.root, WISHES_DIR, WISHES_FILE))).toBe(false);
    expect(getKv(t.db, t.mergeKey)).not.toContain("secret fixture text");
    expect(t.logs).toEqual(["chat_wishes.fold.conflict"]);

    t.tick(30 * 60_000);
    t.age(3 * 60_000);
    changeCache = () => appendFileSync(t.cachePath, suffix);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: "folded", consecutiveFailures: 0, lastSuccessAt: "2026-11-30T10:36:00.000Z" });
    expect(readFileSync(t.cachePath, "utf8")).toBe(suffix);
  });

  test("appends after the prefix check and during cache publication survive the fold", async () => {
    const t = setup();
    const wishesPath = join(t.root, WISHES_DIR, WISHES_FILE);
    const atomicWrite = safety.atomicWrite;
    let appendDuringTrim = true;
    const write = spyOn(safety, "atomicWrite").mockImplementation((path, data, options) => {
      if (path === wishesPath) appendFileSync(t.cachePath, "appended before wishes write\n");
      atomicWrite(path, data, {
        ...options,
        beforeWrite: (temp) => {
          options?.beforeWrite?.(temp);
          if (path === t.cachePath && appendDuringTrim) {
            appendDuringTrim = false;
            appendFileSync(path, "appended during trim\n");
          }
        },
      });
    });
    cleanups.push(() => write.mockRestore());
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();

    expect(readFileSync(t.cachePath, "utf8")).toBe("appended before wishes write\nappended during trim\n");
    expect(t.project()?.merge).toMatchObject({ result: "folded", consecutiveFailures: 0 });
    expect(getKv(t.db, t.recoveryKey)).toBeNull();
  });

  test("a rewritten cache is left untouched even when it still contains the batch after a different prefix", async () => {
    const t = setup();
    const wishesPath = join(t.root, WISHES_DIR, WISHES_FILE);
    const replacement = "\n<!-- chat-wishes entry -->\n## 2026-11-30T10:02:00Z · User message · Fixture\n\nreplacement\n";
    let rewritten = "";
    const atomicWrite = safety.atomicWrite;
    const write = spyOn(safety, "atomicWrite").mockImplementation((path, data, options) => {
      atomicWrite(path, data, options);
      if (path === wishesPath) writeFileSync(t.cachePath, rewritten);
    });
    cleanups.push(() => write.mockRestore());
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "merged text" }]);
    await t.wishes.capture();
    rewritten = replacement + readFileSync(t.cachePath, "utf8");
    t.age(3 * 60_000);
    await t.wishes.fold();

    expect(t.project()?.merge).toMatchObject({ result: "conflict", reason: "conflict", lastAttemptAt: "2026-11-30T10:03:00.000Z", lastSuccessAt: null });
    expect(readFileSync(wishesPath, "utf8")).toContain("folded");
    expect(readFileSync(t.cachePath, "utf8")).toBe(rewritten);
    await t.wishes.fold();
    expect(t.prompts).toHaveLength(1);
    expect(readFileSync(t.cachePath, "utf8")).toBe(rewritten);
    expect(t.project()?.merge).toMatchObject({ result: "conflict", consecutiveFailures: 1 });
    expect(getKv(t.db, t.recoveryKey)).toBeNull();
  });

  test("a legacy fold key keeps the attempt time and repeated failures retain a reason through skipped ticks", async () => {
    const t = setup({ reply: () => { throw new ProviderError("timeout"); } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    setKv(t.db, t.foldKey, String(Date.parse("2026-11-30T09:59:00Z")));
    expect(t.project()?.merge).toMatchObject({ lastAttemptAt: "2026-11-30T09:59:00.000Z", lastSuccessAt: null });
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: null, reason: null });
    t.tick(30 * 60_000);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: "failed", reason: "timeout", consecutiveFailures: 1 });
    t.tick(30 * 60_000);
    await t.wishes.fold();
    expect(t.project()).toMatchObject({
      merge: { result: "failed", reason: "timeout", consecutiveFailures: 2, lastSuccessAt: null }, health: "problem", healthReason: "failed:timeout",
    });
    await t.wishes.fold();
    expect(t.project()).toMatchObject({
      merge: { result: "failed", reason: "timeout", consecutiveFailures: 2 }, health: "problem", healthReason: "failed:timeout",
    });
    t.tick(30 * 60_000);
    writeFileSync(t.cachePath, readFileSync(t.cachePath, "utf8").replace("T10:00:00.000Z", "T11:33:00.000Z"));
    t.age(0);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: "failed", reason: "timeout", consecutiveFailures: 2, nextEligibleAt: "2026-11-30T12:03:00.000Z" });

    writeFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "# Chat wishes\n");
    writeFileSync(t.cachePath, "");
    await t.wishes.fold();
    expect(t.project()).toMatchObject({
      merge: { result: "skipped", reason: "empty", consecutiveFailures: 0, lastAttemptAt: "2026-11-30T11:03:00.000Z" }, health: "ok",
    });
  });

  test("a stuck cache backs off with doubling gaps, pauses after five failures, and resumes after a manual success", async () => {
    let failing = true;
    let elapsed = 0;
    const calls: string[] = [];
    const t = setup({ reply: () => {
      calls.push(new Date(Date.parse("2026-11-30T10:00:00Z") + elapsed).toISOString());
      if (failing) throw new ProviderError("timeout");
      return "# Chat wishes\n\n- ⬜ folded\n";
    } });
    const step = async (minutes: number) => {
      t.tick(minutes * 60_000);
      elapsed += minutes * 60_000;
      await t.wishes.fold();
    };
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(0);
    for (let minute = 0; minute < 24 * 60; minute += 5) await step(5);
    const gaps = calls.slice(1).map((at, i) => (Date.parse(at) - Date.parse(calls[i] ?? at)) / 60_000);
    expect(calls[0]).toBe("2026-11-30T10:05:00.000Z");
    expect(gaps).toEqual([30, 60, 120, 240]);
    expect(t.project()).toMatchObject({
      merge: { result: "failed", reason: "timeout", consecutiveFailures: 5, nextEligibleAt: null }, health: "problem", healthReason: "failed:timeout:paused",
    });

    expect(t.wishes.requestFold(t.root)).toBe("accepted");
    await eventually(() => {
      expect(calls).toHaveLength(6);
      expect(t.project()?.merge).toMatchObject({ consecutiveFailures: 6, nextEligibleAt: null });
    });

    failing = false;
    expect(t.wishes.requestFold(t.root)).toBe("accepted");
    await eventually(() => {
      expect(calls).toHaveLength(7);
      expect(t.project()?.merge).toMatchObject({ result: "folded", consecutiveFailures: 0 });
    });

    t.thread("new", "2026-11-30T10:02:00Z", "running", [{ role: "user", text: "pending" }, { role: "user", text: "more" }]);
    await t.wishes.capture();
    failing = true;
    for (let minute = 0; minute < 60; minute += 5) await step(5);
    expect(calls).toHaveLength(9);
    expect((Date.parse(calls[8] ?? "") - Date.parse(calls[7] ?? "")) / 60_000).toBe(30);
  });

  test("a stored row with five failures and no attempt time stays paused without a scheduled call", async () => {
    const t = setup();
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    setKv(t.db, t.mergeKey, JSON.stringify({
      lastAttemptAt: null, lastSuccessAt: null, result: null, reason: null, consecutiveFailures: 5, lastFailure: null,
    }));
    t.age(3 * 60_000);
    await t.wishes.fold();
    t.tick(24 * 60 * 60_000);
    await t.wishes.fold();
    expect(t.prompts).toHaveLength(0);
    expect(t.project()).toMatchObject({ merge: { consecutiveFailures: 5, nextEligibleAt: null }, health: "problem", healthReason: "paused" });
  });

  test.each([
    ...(["before", "same tick"] as const).flatMap((position) => [
      { position, outcome: "paused", calls: 1, merge: { result: "folded", consecutiveFailures: 0 } },
      { position, outcome: "folds", calls: 1, merge: { result: "folded", consecutiveFailures: 0 } },
      { position, outcome: "fails", calls: 1, merge: { result: "failed", consecutiveFailures: 1 } },
      { position, outcome: "edited", calls: 1, merge: { result: null, consecutiveFailures: 0 } },
    ]),
    { position: "during", outcome: "folds", calls: 1, merge: { result: "folded", consecutiveFailures: 0 } },
    { position: "during", outcome: "fails", calls: 1, merge: { result: "failed", consecutiveFailures: 1 } },
    { position: "during", outcome: "edited", calls: 2, merge: { result: "folded", consecutiveFailures: 0 } },
  ])("a merge requested $position a scheduled run that $outcome calls the provider $calls time(s)", async ({ position, outcome, calls, merge }) => {
    let first = true;
    const t = setup({ reply: () => {
      if (first) {
        first = false;
        if (position === "during") expect(t.wishes.requestFold(t.root)).toBe("accepted");
        if (outcome === "edited") {
          t.wishes.beginEdit(t.root, "session-1");
          expect(t.wishes.endEdit(t.root, "session-1")).toBe("held_back");
        }
      }
      if (outcome === "fails") throw new ProviderError("timeout");
      return "# Chat wishes\n\n- ⬜ folded\n";
    } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    if (outcome === "paused") setKv(t.db, t.mergeKey, JSON.stringify({
      lastAttemptAt: "2026-11-30T10:00:00.000Z", lastSuccessAt: null, result: "failed", reason: "timeout", consecutiveFailures: 5, lastFailure: "failed:timeout",
    }));
    t.age(3 * 60_000);
    if (outcome !== "paused") t.tick(60 * 60_000);
    if (position === "before") expect(t.wishes.requestFold(t.root)).toBe("accepted");
    const scheduled = t.wishes.fold();
    if (position === "same tick") expect(t.wishes.requestFold(t.root)).toBe("accepted");
    await scheduled;
    await eventually(() => {
      expect(t.prompts).toHaveLength(calls);
      expect(t.project()?.merge).toMatchObject(merge);
    });
  });

  test("a merge requested after an edit overlapped the running call runs fresh instead of joining it", async () => {
    let calls = 0;
    const t = setup({ reply: () => {
      calls += 1;
      if (calls > 1) return "# Chat wishes\n\n- ⬜ folded\n";
      t.wishes.beginEdit(t.root, "session-1");
      expect(t.wishes.endEdit(t.root, "session-1")).toBe("held_back");
      expect(t.wishes.requestFold(t.root)).toBe("accepted");
      throw new ProviderError("timeout");
    } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    setKv(t.db, t.mergeKey, JSON.stringify({
      lastAttemptAt: "2026-11-30T10:00:00.000Z", lastSuccessAt: null, result: "failed", reason: "timeout", consecutiveFailures: 4, lastFailure: "failed:timeout",
    }));
    t.age(3 * 60_000);
    t.tick(5 * 60 * 60_000);
    await t.wishes.fold();
    await t.wishes.fold();
    expect(calls).toBe(2);
    expect(t.project()?.merge).toMatchObject({ result: "folded", consecutiveFailures: 0 });
  });

  test("scheduled retry gaps are capped at six hours", async () => {
    const calls: number[] = [];
    let clock = Date.parse("2026-11-30T10:00:00Z");
    const t = setup({ intervalMin: 60, reply: () => { calls.push(clock); throw new ProviderError("timeout"); } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(0);
    for (let minute = 0; minute < 2 * 24 * 60; minute += 30) {
      t.tick(30 * 60_000);
      clock += 30 * 60_000;
      await t.wishes.fold();
    }
    expect(calls.slice(1).map((at, i) => (at - (calls[i] ?? at)) / 60_000)).toEqual([60, 120, 240, 360]);
    expect(t.project()?.merge).toMatchObject({ consecutiveFailures: 5, nextEligibleAt: null });
  });

  test("an 8 hour interval retries every 8 hours, never sooner, and pauses after five failures", async () => {
    const calls: number[] = [];
    let clock = Date.parse("2026-11-30T10:00:00Z");
    const t = setup({ intervalMin: 8 * 60, reply: () => { calls.push(clock); throw new ProviderError("timeout"); } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(0);
    for (let minute = 0; minute < 4 * 24 * 60; minute += 30) {
      t.tick(30 * 60_000);
      clock += 30 * 60_000;
      await t.wishes.fold();
    }
    expect(calls.slice(1).map((at, i) => (at - (calls[i] ?? at)) / 60_000)).toEqual([480, 480, 480, 480]);
    expect(t.project()).toMatchObject({
      merge: { consecutiveFailures: 5, nextEligibleAt: null }, health: "problem", healthReason: "failed:timeout:paused",
    });
  });

  test("conflict outcomes count toward the pause like failures", async () => {
    let calls = 0;
    const t = setup({ reply: (prompt) => {
      calls++;
      writeFileSync(t.cachePath, `\n<!-- chat-wishes entry -->\n## 2026-11-30T10:02:00Z · User message · Fixture\n\nreplacement ${calls}\n`);
      return [wishAddItem(prompt, "ignored")];
    } });
    mkdirSync(join(t.root, WISHES_DIR), { recursive: true });
    writeFileSync(join(t.root, WISHES_DIR, WISHES_FILE), `# Chat wishes\n\n${"- ⬜ item\n".repeat(5)}`);
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      t.tick(5 * 60_000);
      await t.wishes.fold();
    }
    expect(calls).toBe(5);
    expect(t.project()).toMatchObject({ merge: { result: "conflict", consecutiveFailures: 5, nextEligibleAt: null }, healthReason: "conflict:conflict:paused" });
  });

  test("new cache entries age from capture time when the thread was updated earlier", async () => {
    const t = setup();
    await t.wishes.capture();
    t.tick(3 * 60 * 60_000);
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "recently captured" }]);
    await t.wishes.capture();

    expect(t.project()).toMatchObject({ cache: { pending: 1, oldestAt: "2026-11-30T13:00:00.000Z" }, health: "queued" });
    t.tick(60 * 60_000);
    expect(t.project()).toMatchObject({ health: "problem", healthReason: "overdue" });
  });

  test("snapshot refreshes a changed list and distinguishes unreadable from missing", () => {
    const t = setup();
    const dir = join(t.root, WISHES_DIR);
    const path = join(dir, WISHES_FILE);
    mkdirSync(dir);
    expect(t.project()).toBeUndefined();
    writeFileSync(path, "# Chat wishes\n\n- ⬜ first\n");
    expect(t.project()?.list).toMatchObject({ state: "ready", counts: { open: 1, done: 0 } });
    writeFileSync(path, "# Chat wishes\n\n- ✅ fixed\n");
    expect(t.project()?.list).toMatchObject({ state: "ready", counts: { open: 0, done: 1 } });
    rmSync(path);
    symlinkSync(join(t.root, "outside.md"), path);
    expect(t.project()).toMatchObject({ list: { state: "unreadable" }, health: "problem", healthReason: "unreadable" });
  });

  test("disabled does nothing", async () => {
    const t = setup({ enabled: false });
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "x" }]);
    expect(await t.wishes.capture()).toBe(0);
    await t.wishes.fold();
    expect(t.discoveries()).toBe(0);
    expect(t.db.query("SELECT key FROM kv_state").all()).toEqual([]);
    expect(existsSync(join(t.root, WISHES_DIR))).toBe(false);
  });

  test("discovered projects without a list or cache do not get merge status", async () => {
    const t = setup();
    await t.wishes.fold();
    mkdirSync(join(t.root, WISHES_DIR));
    expect(t.wishes.requestFold(t.root)).toBe("accepted");
    await t.wishes.fold();
    expect(t.db.query("SELECT key FROM kv_state").all()).toEqual([]);
  });
});

describe("chat wishes editing", () => {
  const list = "# Chat wishes\n\n## Meetings\n\n- ⬜ record meetings\n  - detail\n- 🟡 name speakers\n\n## Later\n\n- ✅ ship it\n";
  const write = (root: string, text: string) => {
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    writeFileSync(join(root, WISHES_DIR, WISHES_FILE), text);
  };
  const read = (root: string) => readFileSync(join(root, WISHES_DIR, WISHES_FILE), "utf8");
  const editor = (t: ReturnType<typeof setup>, session = "session-1") => (root: string, edit: WishEdit) => {
    const revision = t.wishes.snapshot().projects.find((project) => project.root === root)?.list.revision ?? null;
    t.wishes.beginEdit(root, session);
    return t.wishes.editWish(root, session, revision, edit);
  };

  test("a manual addition owns its ID and a foreign copy gets its own before a board edit", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "# Chat wishes\n");
    expect(edit(t.root, { type: "add", sectionLine: null, text: "Original", status: "open" })).toBe("ok");
    const id = t.project()!.list.sections[0]!.wishes[0]!.id;
    const owner = t.db.query("SELECT text, status FROM item_index WHERE item_id = ?");
    expect(owner.get(id)).toEqual({ text: "Original", status: "open" });
    t.db.run("UPDATE item_index SET file_rel = 'other.md' WHERE item_id = ?", [id]);
    write(t.root, `- ⬜ Copy <!-- pa id=${id} -->\n`);
    expect(edit(t.root, { type: "set", line: 1, textMd: "Copy", status: "done" })).toBe("ok");
    const copy = t.project()!.list.sections[0]!.wishes[0]!.id;
    expect(copy).not.toBe(id);
    expect(owner.get(copy)).toEqual({ text: "Copy", status: "done" });
    expect(owner.get(id)).toEqual({ text: "Original", status: "open" });
  });

  test("an edit whose text parses away is refused instead of dropping the wish", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, list);
    const wishes = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap((section) => section.wishes);
    const before = read(t.root);
    expect(edit(t.root, { type: "set", line: 5, textMd: "record meetings", text: "✅" } as WishEdit)).toBe("unsupported");
    expect(edit(t.root, { type: "add", sectionLine: null, text: "✅", status: "open" } as WishEdit)).toBe("unsupported");
    expect(wishes().map((w) => w.textMd)).toEqual(["record meetings", "name speakers", "ship it"]);
    expect(read(t.root).replace(/ <!-- pa[^>]*-->/g, "")).toBe(before);
  });

  test("a wish PA wrote keeps its AI mark through a status change and loses it when the headline is reworded", async () => {
    const t = setup({ reply: (prompt) => [wishAddItem(prompt, "Show a checkmark in the export")] });
    const edit = editor(t);
    write(t.root, "# Chat wishes\n");
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "show a checkmark" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    const wish = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap((section) => section.wishes)[0]!;
    expect(wish().derivedFrom).toEqual({ kind: "thread", title: "Thread new" });
    expect(edit(t.root, { type: "set", line: wish().line, textMd: wish().textMd, status: "done" })).toBe("ok");
    expect(wish().derivedFrom?.kind).toBe("thread");
    expect(edit(t.root, { type: "set", line: wish().line, textMd: wish().textMd, text: "Show a tick in the export" })).toBe("ok");
    expect(wish().derivedFrom).toBeUndefined();
  });

  test("a snooze edit sets only the marker token, keeps the file ending, and shows on the list", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 -->\n- ⬜ name speakers");
    const wishes = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap((section) => section.wishes);
    expect(wishes().map((wish) => wish.snoozable ?? false)).toEqual([true, false]);
    write(t.root, "# Chat wishes\n\n- ⬜ record meetings\n  on two lines <!-- pa id=wish0001 -->\n");
    expect(wishes()[0]!.snoozable).toBeUndefined();
    write(t.root, "# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 -->\n- ⬜ name speakers");
    expect(edit(t.root, { type: "set", line: 3, textMd: wishes()[0]!.textMd, snoozedUntil: "2026-12-20T09:00:00Z" })).toBe("ok");
    expect(read(t.root)).toBe("# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 snooze=2026-12-20T09:00:00Z -->\n- ⬜ name speakers");
    expect(wishes()[0]!.snoozedUntil).toBe("2026-12-20T09:00:00Z");
    expect(edit(t.root, { type: "set", line: 3, textMd: wishes()[0]!.textMd, snoozedUntil: null })).toBe("ok");
    expect(read(t.root)).toBe("# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 -->\n- ⬜ name speakers");
  });

  test("waiting overrides a heading per wish, including legacy rows, without changing siblings", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "# Chat wishes\n## Waiting on you\n- ⬜ Decide <!-- pa id=wish0001 cat=app -->\n- ⬜ Confirm\n");
    const flags = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap(s => s.wishes.map(w => w.waitingOnUser));
    expect(flags()).toEqual([true, true]);
    expect(edit(t.root, { type: "set", line: 3, textMd: "Decide", waitingOnUser: false })).toBe("ok");
    expect(read(t.root)).toContain("cat=app waiting=0");
    expect(flags()).toEqual([false, true]);
    expect(edit(t.root, { type: "set", line: 4, textMd: "Confirm", waitingOnUser: false })).toBe("ok");
    expect(flags()).toEqual([false, false]);
    expect(edit(t.root, { type: "set", line: 3, textMd: "Decide", waitingOnUser: true })).toBe("ok");
    expect(flags()).toEqual([true, false]);
  });

  test("waiting on someone is a lone marker edit that clears waiting for you, even under a waiting heading", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "# Chat wishes\n## Waiting on you\n- ⬜ Decide <!-- pa id=wish0001 cat=app -->\n");
    const wish = () => t.wishes.snapshot().projects[0]!.list.sections[0]!.wishes[0]!;
    expect(edit(t.root, { type: "set", line: 3, textMd: "Decide", waitingOn: "IT team" })).toBe("ok");
    expect(read(t.root)).toContain("cat=app waiting=0 waitOn=IT%20team -->");
    expect(wish()).toMatchObject({ waitingOnUser: false, waitingOn: "IT team" });
    expect(edit(t.root, { type: "set", line: 3, textMd: "Decide", waitingOn: "IT", status: "done" })).toBe("unsupported");
    expect(edit(t.root, { type: "set", line: 3, textMd: "Decide", waitingOnUser: true })).toBe("ok");
    expect(wish()).toMatchObject({ waitingOnUser: true });
    expect(wish().waitingOn).toBeUndefined();
  });

  test("a category edit sets only its marker token, stands alone, and shows on the list", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 snooze=2026-12-20T09:00:00Z -->\n");
    const wishes = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap((section) => section.wishes);
    expect(edit(t.root, { type: "set", line: 3, textMd: wishes()[0]!.textMd, category: "app" })).toBe("ok");
    expect(read(t.root)).toBe("# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 snooze=2026-12-20T09:00:00Z cat=app -->\n");
    expect(wishes()[0]!.category).toBe("app");
    expect(edit(t.root, { type: "set", line: 3, textMd: wishes()[0]!.textMd, category: "infra", status: "done" })).toBe("unsupported");
    expect(edit(t.root, { type: "set", line: 3, textMd: wishes()[0]!.textMd, category: null })).toBe("ok");
    expect(read(t.root)).toBe("# Chat wishes\n\n- ⬜ record meetings <!-- pa id=wish0001 snooze=2026-12-20T09:00:00Z -->\n");
    write(t.root, "# Chat wishes\n\n- ⬜ name speakers\n");
    expect(edit(t.root, { type: "set", line: 3, textMd: wishes()[0]!.textMd, category: "app" })).toBe("unsupported");
  });

  test("an added wish carries its category in its marker", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "# Chat wishes\n\n## Wishes\n\n- ⬜ record meetings\n");
    const wishes = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap((section) => section.wishes);
    expect(edit(t.root, { type: "add", sectionLine: null, status: "open", text: "name speakers", category: "people" })).toBe("ok");
    expect(read(t.root)).toMatch(/- ⬜ name speakers <!-- pa id=\S+ cat=people -->\n$/);
    expect(wishes().find((wish) => wish.textMd === "name speakers")?.category).toBe("people");
  });

  test("a wish line copied with its marker leaves neither copy marked", async () => {
    const t = setup({ reply: (prompt) => [wishAddItem(prompt, "Show a checkmark in the export")] });
    write(t.root, "# Chat wishes\n");
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "show a checkmark" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    const wishes = () => t.wishes.snapshot().projects[0]!.list.sections.flatMap((section) => section.wishes);
    expect(wishes().map((wish) => wish.derivedFrom?.kind ?? null)).toEqual(["thread"]);
    expect(wishes().some((wish) => "markerId" in wish)).toBe(false);
    const file = read(t.root);
    const line = file.split("\n").find((text) => text.includes("<!-- pa id="))!;
    write(t.root, file.replace(line, `${line}\n${line}`));
    expect(wishes().map((wish) => wish.derivedFrom ?? null)).toEqual([null, null]);
  });

  const visible = (text: string) => text.replace(/ <!-- pa id=[a-f0-9]{8} -->/g, "");

  test("an edit pauses merging until every editor is done, and incoming messages keep queueing", async () => {
    const t = setup({ reply: () => "# Chat wishes\n\n## Meetings\n\n- ⬜ record meetings\n- 🟡 name speakers\n- ⬜ new wish\n" });
    const edit = editor(t);
    write(t.root, list);
    await t.wishes.capture();
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("ok");
    expect(t.wishes.beginEdit(t.root, "session-2")).toBe("ok");
    expect(t.project()?.editing).toBe(true);
    expect(edit(t.root, { type: "set", line: 5, textMd: "record meetings", status: "done" })).toBe("ok");
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "new wish" }]);
    await t.wishes.capture();
    expect(readFileSync(t.cachePath, "utf8")).toContain("new wish");
    for (let step = 0; step < 10; step++) {
      t.age(4 * 60_000);
      expect(t.wishes.touchEdit(t.root, "session-1")).toBe("ok");
      expect(t.wishes.touchEdit(t.root, "session-2")).toBe("ok");
    }
    await t.wishes.fold();
    expect(t.prompts.length).toBe(0);
    expect(t.wishes.requestFold(t.root)).toBe("editing");
    expect(visible(read(t.root))).toContain("- ✅ record meetings\n  - detail\n");

    t.wishes.endEdit(t.root, "session-1");
    t.wishes.endEdit(t.root, "unknown");
    await t.wishes.fold();
    expect(t.prompts.length).toBe(0);
    t.wishes.endEdit(t.root, "session-2");
    await t.wishes.fold();
    expect(t.prompts.length).toBe(1);
    expect(t.prompts[0]).toContain("done | record meetings");
    expect(t.project()?.editing).toBe(false);
  });

  test("a session lives while it is used and ends after five idle minutes; edits need a live one", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, list);
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("ok");
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("exists");
    t.tick(4 * 60_000);
    expect(t.wishes.touchEdit(t.root, "session-1")).toBe("ok");
    t.tick(4 * 60_000);
    expect(t.project()?.editing).toBe(true);
    t.tick(2 * 60_000);
    expect(t.project()?.editing).toBe(false);
    expect(t.wishes.touchEdit(t.root, "session-1")).toBe("not_editing");
    expect(t.wishes.editWish(t.root, "session-1", t.project()?.list.revision ?? null, { type: "delete", line: 5, textMd: "record meetings" })).toBe("not_editing");
    expect(edit(t.root, { type: "delete", line: 5, textMd: "record meetings" }), "a new session edits again").toBe("ok");
    t.wishes.endEdit(t.root, "session-1");
    expect(t.wishes.editWish(t.root, "session-1", t.project()?.list.revision ?? null, { type: "delete", line: 5, textMd: "name speakers" })).toBe("not_editing");
    expect(t.wishes.touchEdit("/nowhere", "session-1")).toBe("not_editing");
  });

  test("a new wish with no section skips Waiting on the user, and history keeps one copy per session", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "## Work\n\n- ⬜ a\n\n## Waiting on the user\n\n- ⬜ decide\n");
    expect(edit(t.root, { type: "add", sectionLine: null, status: "partly", text: "b" })).toBe("ok");
    expect(visible(read(t.root))).toBe("## Work\n\n- ⬜ a\n- 🟡 b\n\n## Waiting on the user\n\n- ⬜ decide\n");
    t.tick(1000);
    expect(edit(t.root, { type: "add", sectionLine: null, status: "open", text: "c" })).toBe("ok");
    expect(readdirSync(join(t.root, WISHES_DIR, "history")).length).toBe(1);
    write(t.root, "# Chat wishes\n\n# Waiting on the user\n\n- ⬜ decide\n");
    expect(edit(t.root, { type: "add", sectionLine: null, status: "open", text: "d" })).toBe("ok");
    expect(visible(read(t.root))).toBe("# Chat wishes\n\n## Wishes\n\n- ⬜ d\n\n# Waiting on the user\n\n- ⬜ decide\n");
    expect(t.project()?.list.sections[0]?.wishes[0]).toMatchObject({ textMd: "d", waitingOnUser: false });
  });

  test("ending the last live session merges at once, even with an expired one left", async () => {
    const t = setup({ reply: () => "# Chat wishes\n\n- ⬜ merged\n" });
    write(t.root, list);
    appendFileSync(t.cachePath, "\n<!-- chat-wishes entry -->\n## 2026-11-30T09:00:00Z · User message · T (x)\n\nhi\n");
    t.age(40 * 60_000);
    expect(t.wishes.beginEdit(t.root, "old-session")).toBe("ok");
    t.tick(2 * 60_000);
    expect(t.wishes.beginEdit(t.root, "new-session")).toBe("ok");
    t.tick(4 * 60_000);
    expect(t.wishes.touchEdit(t.root, "new-session")).toBe("ok");
    t.wishes.endEdit(t.root, "new-session");
    await Bun.sleep(20);
    expect(t.prompts.length).toBe(1);
  });

  test("an edit started while a merge runs wins; the merge is held back, offered at the end, and reruns on the edited list", async () => {
    let release = () => {};
    let held: Promise<void> | null = Promise.resolve();
    const t = setup({ reply: (prompt) => [wishAddItem(prompt, "from the model")] });
    const edit = editor(t);
    write(t.root, list);
    appendFileSync(t.cachePath, "\n<!-- chat-wishes entry -->\n## 2026-11-30T09:00:00Z · User message · T (x)\n\nhi there\n");
    t.age(40 * 60_000);
    const complete = t.complete;
    // The first model call waits until the edit has ended and the rerun was requested.
    held = new Promise((resolve) => { release = resolve; });
    t.setComplete(async (...args) => {
      const gate = held;
      held = null;
      await gate;
      return complete(...args);
    });
    const first = t.wishes.fold();
    await Bun.sleep(5);
    expect(edit(t.root, { type: "set", line: 5, textMd: "record meetings", status: "done" })).toBe("ok");
    expect(t.wishes.endEdit(t.root, "session-1")).toBe("held_back");
    expect(t.wishes.requestFold(t.root)).toBe("accepted");
    release();
    await first;
    await eventually(() => {
      expect(t.prompts.length).toBe(2);
      expect(visible(read(t.root))).toContain("- ✅ record meetings");
      expect(visible(read(t.root))).toContain("from the model");
    });
    expect(t.prompts[1]).toContain("done | record meetings");
  });

  test("an edit that didn't overlap a merge ends plainly", () => {
    const t = setup();
    write(t.root, list);
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("ok");
    expect(t.wishes.endEdit(t.root, "session-1")).toBe("ok");
  });

  test("edits change status and text, add, delete, and refuse a list that changed", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, list);
    const old = t.project()?.list.revision ?? null;
    expect(edit(t.root, { type: "set", line: 7, textMd: "name speakers", text: "name every speaker" })).toBe("ok");
    expect(visible(read(t.root))).toContain("- 🟡 name every speaker\n");
    expect(t.wishes.editWish(t.root, "session-1", old, { type: "delete", line: 5, textMd: "record meetings" })).toBe("stale");
    expect(edit(t.root, { type: "set", line: 7, textMd: "name speakers", status: "done" })).toBe("stale");
    expect(edit(t.root, { type: "add", sectionLine: 3, status: "open", text: "  export\nnotes " })).toBe("ok");
    expect(visible(read(t.root))).toContain("- 🟡 name every speaker\n- ⬜ export notes\n\n## Later");
    expect(edit(t.root, { type: "delete", line: 5, textMd: "record meetings" })).toBe("ok");
    expect(visible(read(t.root))).toContain("## Meetings\n\n- 🟡 name every speaker\n");
    expect(readdirSync(join(t.root, WISHES_DIR, "history")).length).toBeGreaterThan(0);
  });

  test("deleting a wish takes exactly its Markdown list item", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "## A\n\n- ⬜ first\ncontinued\n - ✅ second\n- ⬜ third\n");
    expect(t.project()?.list.sections[0]?.wishes.map((wish) => wish.line)).toEqual([3, 5, 6]);
    expect(edit(t.root, { type: "delete", line: 3, textMd: "first\ncontinued" })).toBe("ok");
    expect(visible(read(t.root))).toBe("## A\n\n - ✅ second\n- ⬜ third\n");
  });

  test("reopened markers and bold-wrapped bullets", () => {
    const t = setup();
    const edit = editor(t);
    write(t.root, "## A\n\n- ✅ came back 🔁\n- **✅ fancy**\n- ✅ First. 🔁 Second\n");
    expect(edit(t.root, { type: "set", line: 3, textMd: "came back 🔁", status: "partly" })).toBe("ok");
    expect(visible(read(t.root))).toContain("- 🟡 came back\n");
    expect(edit(t.root, { type: "set", line: 4, textMd: "**fancy**", status: "open" })).toBe("unsupported");
    expect(edit(t.root, { type: "set", line: 5, textMd: "First. 🔁 Second", status: "done" })).toBe("ok");
    expect(t.project()?.list.sections[0]?.wishes[2]).toMatchObject({ status: "done", textMd: "First. Second" });
  });

  test("added projects show without a list, take edits, never capture threads and can be removed", async () => {
    const t = setup();
    const edit = editor(t);
    const extra = join(t.root, "..", "extra");
    mkdirSync(extra);
    expect(t.wishes.addProject("", join(t.root, "..", "missing"))).toBe("invalid_root");
    expect(t.wishes.addProject("x", "relative/path")).toBe("invalid_root");
    expect(t.wishes.addProject("Dup", t.root)).toBe("exists");
    expect(t.wishes.addProject("  Extra  one ", `${extra}/`)).toBe("ok");
    expect(t.wishes.addProject("again", extra)).toBe("exists");
    const added = t.wishes.snapshot().projects.find((project) => project.root === extra);
    expect(added).toMatchObject({ name: "Extra one", manual: true, list: { state: "missing", revision: null } });
    expect(edit(extra, { type: "add", sectionLine: null, status: "open", text: "first" })).toBe("ok");
    expect(visible(read(extra))).toBe("# Chat wishes\n\n## Wishes\n\n- ⬜ first\n");
    await t.wishes.capture();
    expect(existsSync(join(extra, WISHES_DIR, CACHE_FILE))).toBe(false);
    expect(t.wishes.removeProject(t.root)).toBe(false);
    expect(t.wishes.removeProject(extra)).toBe(true);
    expect(t.wishes.snapshot().projects.some((project) => project.root === extra)).toBe(false);
  });

  test("added projects survive a T3 discovery failure and the root folder gets a label", () => {
    const t = setup();
    const extra = join(t.root, "..", "extra");
    mkdirSync(extra);
    expect(t.wishes.addProject("", "/")).toBe("ok");
    expect(t.wishes.addProject("Extra", extra)).toBe("ok");
    t.failDiscovery(true);
    const snapshot = t.wishes.snapshot();
    expect(snapshot.discoveryError).toBe("t3_discovery");
    expect(snapshot.projects.map(({ name, root }) => [name, root])).toEqual([["/", "/"], ["Extra", extra]]);
    expect(t.wishes.beginEdit(extra, "session-1")).toBe("ok");
  });

  test("an added folder is stored by its real path and refused once a symlink replaces it", () => {
    const t = setup();
    const base = join(t.root, "..");
    const real = join(base, "real");
    mkdirSync(real);
    symlinkSync(real, join(base, "alias"));
    expect(t.wishes.addProject("Real", join(base, "alias"))).toBe("ok");
    expect(t.wishes.addProject("Again", real)).toBe("exists");
    expect(t.wishes.snapshot().projects.at(-1)?.root).toBe(real);
    const moved = join(base, "moved");
    mkdirSync(moved);
    rmSync(real, { recursive: true });
    symlinkSync(moved, real);
    expect(t.wishes.beginEdit(real, "session-1")).toBe("unknown_root");
    expect(t.wishes.editWish(real, "session-1", null, { type: "add", sectionLine: null, status: "open", text: "x" })).toBe("unknown_root");
    expect(existsSync(join(moved, WISHES_DIR))).toBe(false);
  });

  test("snapshot reports a running sync", async () => {
    const t = setup({ reply: () => "# Chat wishes\n\n- ⬜ a\n" });
    write(t.root, list);
    appendFileSync(join(t.root, WISHES_DIR, CACHE_FILE), "\n<!-- chat-wishes entry -->\n## 2026-11-30T09:00:00Z · User message · T (x)\n\nhi\n");
    expect(t.wishes.snapshot().syncing).toBe(false);
    const run = t.wishes.tick();
    expect(t.wishes.snapshot().syncing).toBe(true);
    await run;
    expect(t.wishes.snapshot().syncing).toBe(false);
    expect(t.wishes.beginEdit("/nowhere", "session-1")).toBe("unknown_root");
  });

  test("set_sub and delete_sub edit/splice a single sub-bullet byte-preservingly and enforce stale/unsupported guards", () => {
    const errorCode = (fn: () => void): string | null => {
      try {
        fn();
        return null;
      } catch (error) {
        return error instanceof WishEditError ? error.code : "other";
      }
    };
    const crlfBom = [
      "\uFEFF## Core",
      "",
      "- ⬜ Ship sub-point editing <!-- pa id=w2000001 -->",
      "\t+ Tab plus detail",
      "  - First detail",
      "  * Star detail <!-- pa id=sub20001 -->",
      "  - Note: Keep this note",
      "  - Change: both",
      "  - Council: Opus / Sol r1 9/9",
      "  - Multi-line detail",
      "    second line",
      "  - Parent detail",
      "    - Grandchild detail",
      "  1. Ordered detail",
      "",
      "- 🟡 Untouched sibling wish",
      "  - Sibling detail",
    ].join("\r\n");

    // set_sub keeps exact indentation, `* ` marker, trailing PA comment, CRLF, BOM, and every other line byte-identical.
    const edited = applyWishEdit(crlfBom, {
      type: "set_sub",
      line: 3,
      textMd: "Ship sub-point editing",
      subLine: 6,
      current: "Star detail",
      text: "Updated star detail",
    });
    const beforeLines = crlfBom.split(/(?<=\n)/);
    const afterLines = edited.split(/(?<=\n)/);
    expect(afterLines).toHaveLength(beforeLines.length);
    for (let i = 0; i < beforeLines.length; i++) {
      if (i === 5) {
        expect(afterLines[i]).toBe("  * Updated star detail <!-- pa id=sub20001 -->\r\n");
      } else {
        expect(afterLines[i]).toBe(beforeLines[i]);
      }
    }

    // Tab + `+ ` marker preservation without trailing newline on file.
    const editedTab = applyWishEdit(crlfBom, {
      type: "set_sub",
      line: 3,
      textMd: "Ship sub-point editing",
      subLine: 4,
      current: "Tab plus detail",
      text: "Updated tab detail",
    });
    expect(editedTab.split(/(?<=\n)/)[3]).toBe("\t+ Updated tab detail\r\n");

    // delete_sub splices ONLY the single line and leaves every remaining line byte-identical.
    const deleted = applyWishEdit(edited, {
      type: "delete_sub",
      line: 3,
      textMd: "Ship sub-point editing",
      subLine: 5,
      current: "First detail",
    });
    const expectedAfterDelete = [...afterLines.slice(0, 4), ...afterLines.slice(5)].join("");
    expect(deleted).toBe(expectedAfterDelete);

    // Stale guards.
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Wrong parent", subLine: 5, current: "First detail", text: "x" }))).toBe("stale");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 5, current: "Wrong current", text: "x" }))).toBe("stale");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 17, current: "Sibling detail", text: "x" }))).toBe("stale");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "delete_sub", line: 3, textMd: "Ship sub-point editing", subLine: 3, current: "Ship sub-point editing" }))).toBe("stale");
    expect(errorCode(() => applyWishEdit("- ⬜ Loose\n  - One\n\n  - Two\n", { type: "delete_sub", line: 1, textMd: "Loose", subLine: 3, current: "Two" }))).toBe("stale");

    // Unsupported guards: Note, Change, Council, multi-line, nested, ordered, empty/whitespace, HTML comment, block-breaking, marker swallowing.
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 7, current: "Note: Keep this note", text: "x" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "delete_sub", line: 3, textMd: "Ship sub-point editing", subLine: 8, current: "Change: both" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "delete_sub", line: 3, textMd: "Ship sub-point editing", subLine: 9, current: "Council: Opus / Sol r1 9/9" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 10, current: "Multi-line detail", text: "x" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "delete_sub", line: 3, textMd: "Ship sub-point editing", subLine: 11, current: "second line" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 12, current: "Parent detail", text: "x" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "delete_sub", line: 3, textMd: "Ship sub-point editing", subLine: 13, current: "Grandchild detail" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 14, current: "Ordered detail", text: "x" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 5, current: "First detail", text: "" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 5, current: "First detail", text: "   \t  " }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 5, current: "First detail", text: "Injected <!-- pa id=x -->" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 5, current: "First detail", text: "```" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 5, current: "First detail", text: "Note: hijacked" }))).toBe("unsupported");
    expect(errorCode(() => applyWishEdit(crlfBom, { type: "set_sub", line: 3, textMd: "Ship sub-point editing", subLine: 6, current: "Star detail", text: "Fix <!DOCTYPE x" }))).toBe("unsupported");

    // Via chatWishes.editWish: revision check, live lease, and no trailing-newline mutation on untouched lines.
    const t = setup();
    const edit = editor(t);
    const noFinalNl = "## Core\n\n- ⬜ Wish\n  - First\n  - Second";
    write(t.root, noFinalNl);
    const staleRev = t.project()?.list.revision ?? null;
    expect(edit(t.root, { type: "set_sub", line: 3, textMd: "Wish", subLine: 4, current: "First", text: "First v2" })).toBe("ok");
    expect(visible(read(t.root))).toBe("## Core\n\n- ⬜ Wish\n  - First v2\n  - Second");
    expect(t.wishes.editWish(t.root, "session-1", staleRev, { type: "delete_sub", line: 3, textMd: "Wish", subLine: 5, current: "Second" })).toBe("stale");
    expect(edit(t.root, { type: "delete_sub", line: 3, textMd: "Wish", subLine: 5, current: "Second" })).toBe("ok");
    expect(visible(read(t.root))).toBe("## Core\n\n- ⬜ Wish\n  - First v2\n");
  });
});

test("the extraction prompt asks for owner-facing items and keeps engineering trail out", () => {
  const prompt = buildThreadExtractionPrompt("", []);
  expect(prompt).toContain(ITEM_TEXT_RULES);
  expect(prompt).not.toContain("`Change: app UI`");
  expect(prompt).not.toContain("`Council: none`");
});

describe("chat wishes whole-file write", () => {
  const path = (root: string) => join(root, WISHES_DIR, WISHES_FILE);
  const seed = (root: string, text: string) => {
    mkdirSync(join(root, WISHES_DIR), { recursive: true });
    writeFileSync(path(root), text);
  };

  test("needs a live lease and the listed revision, and keeps the file's CRLF and BOM", () => {
    const t = setup();
    const old = "\uFEFF# Chat wishes\r\n\r\n## Meetings\r\n\r\n- ⬜ record meetings <!-- pa id=wish0001 -->\r\n- 🟡 name speakers <!-- pa id=wish0002 -->\r\n";
    seed(t.root, old);
    const revision = t.project()?.list.revision ?? null;
    const text = "# Chat wishes\n\n## Meetings\n\n- ✅ record meetings <!-- pa id=wish0001 -->\n- ⬜ new wish\n";
    expect(t.wishes.writeWishesFile(t.root, "session-1", revision, text)).toEqual({ ok: false, error: "not_editing" });
    expect(t.wishes.writeWishesFile(join(t.root, "nope"), "session-1", revision, text)).toEqual({ ok: false, error: "unknown_root" });
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("ok");
    expect(t.wishes.writeWishesFile(t.root, "session-1", "0".repeat(16), text)).toEqual({ ok: false, error: "stale" });
    expect(t.wishes.writeWishesFile(t.root, "session-1", revision, `${text}- ⬜ x <!-- pa id=wish0002 --> <!-- pa id=wish0002 -->\n`))
      .toEqual({ ok: false, error: "unsupported", reason: "duplicate_marker" });
    expect(readFileSync(path(t.root), "utf8")).toBe(old);

    const result = t.wishes.writeWishesFile(t.root, "session-1", revision, text);
    expect(readFileSync(path(t.root), "utf8").replace(/ <!-- pa id=[a-f0-9]{8} -->/g, "")).toBe("\uFEFF# Chat wishes\r\n\r\n## Meetings\r\n\r\n- ✅ record meetings <!-- pa id=wish0001 -->\r\n- ⬜ new wish\r\n");
    expect(result).toEqual({ ok: true, revision: t.project()?.list.revision ?? "", text: readFileSync(path(t.root), "utf8") });
    const events = t.db.query("SELECT type, item_id, reason, payload_json FROM activity_events ORDER BY ts, type").all() as {
      type: string; item_id: string; reason: string | null; payload_json: string;
    }[];
    expect(events.map(({ type, item_id, reason }) => ({ type, item_id, reason }))).toEqual(expect.arrayContaining([
      { type: "undone", item_id: "wish0002", reason: "deleted_by_user" },
      { type: "applied", item_id: "wish0001", reason: null },
    ]));
    expect(JSON.parse(events.find((event) => event.type === "applied")!.payload_json)).toMatchObject({ kind: "wish.set", status: "done" });
  });

  test("a write holds merges back like item edits until the editor ends", async () => {
    const t = setup({ reply: () => "# Chat wishes\n\n## Meetings\n\n- ⬜ from chat\n" });
    seed(t.root, "# Chat wishes\n\n## Meetings\n\n- ⬜ record meetings\n");
    await t.wishes.capture();
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("ok");
    const revision = t.project()?.list.revision ?? null;
    expect(t.wishes.writeWishesFile(t.root, "session-1", revision, "# Chat wishes\n\n## Meetings\n\n- ✅ record meetings\n")).toMatchObject({ ok: true });
    expect(t.wishes.requestFold(t.root)).toBe("editing");
    await t.wishes.fold();
    expect(t.prompts.length).toBe(0);
    expect(readFileSync(path(t.root), "utf8").replace(/ <!-- pa id=[a-f0-9]{8} -->/g, "")).toBe("# Chat wishes\n\n## Meetings\n\n- ✅ record meetings\n");
  });

  test("user-made ##/###/#### headings survive the sheet save, the chat-wishes merge and the list read", async () => {
    const t = setup({ reply: (prompt) => [wishAddItem(prompt, "export to PDF", "Sync"), wishAddItem(prompt, "dark mode", "Look")] });
    seed(t.root, "# Chat wishes\n\n## App\n\n- ⬜ record meetings <!-- pa id=wish0001 -->\n- 🟡 sync notes <!-- pa id=wish0002 -->\n- ⬜ offline cache <!-- pa id=wish0003 -->\n");
    const sheet = [
      "# Chat wishes", "", "## App", "", "- ⬜ record meetings <!-- pa id=wish0001 -->", "",
      "### Sync", "", "- 🟡 sync notes <!-- pa id=wish0002 -->", "- ⬜ sync calendars", "",
      "#### Offline", "", "- ⬜ offline cache <!-- pa id=wish0003 -->", "- ⬜ offline search", "",
      "## Later", "", "- ⬜ widgets", "",
    ].join("\n");
    const headings = (text: string) => text.split("\n").filter((line) => /^#{1,6} /.test(line));
    const unstamped = (text: string) => text.replace(/ <!-- pa id=[a-f0-9]{8} -->/g, "");
    expect(t.wishes.beginEdit(t.root, "session-1")).toBe("ok");
    expect(t.wishes.writeWishesFile(t.root, "session-1", t.project()?.list.revision ?? null, sheet)).toMatchObject({ ok: true });
    expect(unstamped(readFileSync(path(t.root), "utf8"))).toBe(sheet);
    t.wishes.endEdit(t.root, "session-1");
    await Bun.sleep(20);

    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "export sync to PDF and add dark mode" }]);
    await t.wishes.capture();
    t.age(5 * 60_000);
    await t.wishes.fold();
    expect(t.project()?.merge).toMatchObject({ result: "folded" });
    const merged = readFileSync(path(t.root), "utf8");
    expect(headings(merged)).toEqual([...headings(sheet), "## Look"]);
    expect(unstamped(merged)).toBe(sheet.replace("- ⬜ sync calendars\n", "- ⬜ sync calendars\n- ⬜ export to PDF\n") + "\n## Look\n\n- ⬜ dark mode\n");
    expect(t.project()?.list.sections.map((section) => [section.title, section.wishes.map((wish) => wish.textMd)])).toEqual([
      ["App", ["record meetings"]],
      ["Sync", ["sync notes", "sync calendars", "export to PDF"]],
      ["Offline", ["offline cache", "offline search"]],
      ["Later", ["widgets"]],
      ["Look", ["dark mode"]],
    ]);
  });
});
