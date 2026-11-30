import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { CACHE_FILE, createChatWishes, firstEntries, WISHES_DIR, WISHES_FILE, type WishesDiscovery } from "../src/automations/chatWishes";
import { type Complete, ProviderError } from "../src/core/providers";
import * as safety from "../src/core/safety";
import { getKv, openState, setKv } from "../src/core/state";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function setup(options: { reply?: (prompt: string) => string; enabled?: boolean; untrustedReadyAt?: () => number } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pa-wishes-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  const db = openState(dir);
  cleanups.push(() => db.close());
  let clock = Date.parse("2026-11-30T10:00:00Z");
  const rows: T3ThreadRow[] = [];
  const shows = new Map<string, T3ThreadShow>();
  const prompts: string[] = [];
  const complete: Complete = async (_task, prompt, schema, _deadline, feature) => {
    expect(feature).toBe("automation:chatWishes");
    prompts.push(prompt);
    return { data: schema.parse({ markdown: options.reply?.(prompt) ?? "# Chat wishes\n\n- ⬜ folded\n" }), providerId: "anthropic", model: "m" };
  };
  let discoveries = 0;
  const discover: WishesDiscovery = () => {
    discoveries++;
    return { ok: true, projects: [{ projectId: "p1", name: "Project One", root }] };
  };
  const logs: string[] = [];
  const wishes = createChatWishes({
    db, providers: { complete, untrustedReadyAt: options.untrustedReadyAt ?? (() => 0) }, now: () => clock, log: (code) => logs.push(code),
    t3: { listThreads: async () => rows, showThread: async (id) => shows.get(id) ?? { thread: {}, messages: [] } },
    discover,
    config: () => ({ enabled: options.enabled ?? true, fold_interval_min: 30, exclude_roots: [] }),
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
    root, wishes, thread, prompts, cachePath, age, logs, db, discoveries: () => discoveries, project: () => wishes.snapshot().projects[0],
    mergeKey: `automations.chat_wishes.merge.${root}`, foldKey: `automations.chat_wishes.fold.${root}`,
    recoveryKey: `automations.chat_wishes.recovery.${root}`,
    setEnabled: (value: boolean) => { options.enabled = value; }, tick: (ms: number) => { clock += ms; },
  };
}

describe("chat wishes automation", () => {
  test("old threads are baselined, new messages and final answers are cached once", async () => {
    const t = setup();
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

  test("an edit made while the model runs wins, and turning off during a fold publishes nothing", async () => {
    let during = () => {};
    const t = setup({ reply: () => { during(); return "# Chat wishes\n\n- ⬜ from the model\n"; } });
    const wishesPath = join(t.root, WISHES_DIR, WISHES_FILE);
    mkdirSync(join(t.root, WISHES_DIR), { recursive: true });
    writeFileSync(wishesPath, "# Chat wishes\n");
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "x" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    during = () => writeFileSync(wishesPath, "# Chat wishes\n\n- ✅ edited by hand\n");
    await t.wishes.fold();
    expect(readFileSync(wishesPath, "utf8")).toContain("edited by hand");
    expect(readFileSync(t.cachePath, "utf8")).toContain("x");

    t.tick(30 * 60_000);
    during = () => t.setEnabled(false);
    await t.wishes.fold();
    expect(readFileSync(wishesPath, "utf8")).toContain("edited by hand");
    expect(readFileSync(t.cachePath, "utf8")).toContain("x");
    expect(t.project()?.merge).toMatchObject({ result: "skipped", reason: "disabled", lastSuccessAt: null });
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

  test("fold waits for a quiet cache, writes the list, keeps history and empties the cache", async () => {
    const t = setup({ reply: () => "# Chat wishes\n\n- ⬜ add dark mode\n" });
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
    expect(t.prompts[0]).toContain("copy new source links only from the cache entry headers");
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
    expect(readdirSync(join(t.root, WISHES_DIR, "history")).length).toBe(1);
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

  test("a rewrite that drops most of the list is rejected and the cache kept", async () => {
    const t = setup({ reply: () => "# Chat wishes\n" });
    mkdirSync(join(t.root, WISHES_DIR), { recursive: true });
    writeFileSync(join(t.root, WISHES_DIR, WISHES_FILE), `# Chat wishes\n\n${"- ⬜ item\n".repeat(50)}`);
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "x" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(readFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "utf8")).toContain("- ⬜ item");
    expect(readFileSync(t.cachePath, "utf8")).toContain("x");
    expect(t.project()?.merge).toMatchObject({ result: "rejected", reason: "too_short", consecutiveFailures: 1, lastSuccessAt: null });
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
    expect(t.project()?.merge).toMatchObject({ result: "failed", reason: "timeout", consecutiveFailures: 2, nextEligibleAt: "2026-11-30T11:35:00.000Z" });

    writeFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "# Chat wishes\n");
    writeFileSync(t.cachePath, "");
    await t.wishes.fold();
    expect(t.project()).toMatchObject({
      merge: { result: "skipped", reason: "empty", consecutiveFailures: 0, lastAttemptAt: "2026-11-30T11:03:00.000Z" }, health: "ok",
    });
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
