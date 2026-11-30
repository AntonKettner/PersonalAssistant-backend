import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { CACHE_FILE, createChatWishes, firstEntries, WISHES_DIR, WISHES_FILE } from "../src/automations/chatWishes";
import { type Complete, ProviderError } from "../src/core/providers";
import { openState } from "../src/core/state";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function setup(options: { reply?: (prompt: string) => string; enabled?: boolean } = {}) {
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
  const complete = (async (_task, prompt, schema, _deadline, feature) => {
    expect(feature).toBe("automation:chatWishes");
    prompts.push(prompt);
    return { data: schema.parse({ markdown: options.reply?.(prompt) ?? "# Chat wishes\n\n- ⬜ folded\n" }), providerId: "anthropic", model: "m" };
  }) as Complete;
  const wishes = createChatWishes({
    db, complete, now: () => clock,
    t3: { listThreads: async () => rows, showThread: async (id) => shows.get(id) ?? { thread: {}, messages: [] } },
    projects: () => [{ projectId: "p1", root }],
    config: () => ({ enabled: options.enabled ?? true, fold_interval_min: 30, exclude_roots: [] }),
  });
  const thread = (id: string, updatedAt: string, status: string, messages: T3ThreadShow["messages"], createdAt = updatedAt, title = `Thread ${id}`) => {
    const row = { threadId: id, projectId: "p1", title, status, createdAt, updatedAt };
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
  return { root, wishes, thread, prompts, cachePath, age, setEnabled: (value: boolean) => { options.enabled = value; }, tick: (ms: number) => { clock += ms; } };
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

    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.prompts[0]).toContain("add dark mode");
    expect(readFileSync(join(t.root, WISHES_DIR, WISHES_FILE), "utf8")).toContain("add dark mode");
    expect(readFileSync(t.cachePath, "utf8")).toBe("");

    t.thread("new", "2026-11-30T10:20:00Z", "running", [{ role: "user", text: "add dark mode" }, { role: "user", text: "and a light one" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    expect(t.prompts.length).toBe(1);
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

  test("a provider cooldown does not start another fold interval", async () => {
    let attempts = 0;
    const t = setup({ reply: () => {
      attempts++;
      if (attempts === 1) throw new ProviderError("cooldown", Date.parse("2026-11-30T10:05:00Z"));
      return "# Chat wishes\n\n- ⬜ folded\n";
    } });
    await t.wishes.capture();
    t.thread("new", "2026-11-30T10:01:00Z", "running", [{ role: "user", text: "pending" }]);
    await t.wishes.capture();
    t.age(3 * 60_000);
    await t.wishes.fold();
    t.tick(2 * 60_000);
    await t.wishes.fold();
    expect(readFileSync(t.cachePath, "utf8")).toBe("");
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
  });

  test("disabled does nothing", async () => {
    const t = setup({ enabled: false });
    t.thread("new", "2026-11-30T10:10:00Z", "running", [{ role: "user", text: "x" }]);
    expect(await t.wishes.capture()).toBe(0);
    expect(existsSync(join(t.root, WISHES_DIR))).toBe(false);
  });
});
