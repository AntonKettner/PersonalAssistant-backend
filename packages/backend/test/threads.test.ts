import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChildEnv, type SseEvent } from "@pa/shared";
import { loadValidated } from "@pa/shared/paths";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createSecretsStore } from "../src/core/secrets";
import { type SettingsStore } from "../src/core/settings";
import { openState } from "../src/core/state";
import { type OpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { bindRoots, readT3Projects } from "../src/threads/binding";
import { createThreadService, THREADS_MAIN_APP_ONLY } from "../src/threads/service";
import { createT3Cli, T3Error } from "../src/threads/t3";
import { createVoiceDispatcher, UNKNOWN_DELIVERY_NOTICE } from "../src/voice/dispatch";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function temp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pa-threads-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Reply = { stdout?: unknown; stderr?: string; exit?: number; sleep?: number; insert?: { db: string; id: string; root: string } };
type Fixture = Partial<Record<"list" | "show" | "send" | "start" | "add", Reply>>;

// A fake `t3` that answers from mock.json next to it and logs argv, stdin and env keys; it never reaches a real T3.
function fakeT3(dir: string) {
  const cli = join(dir, "t3");
  writeFileSync(cli, `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const here = dirname(process.argv[1]);
const args = process.argv.slice(2);
const key = args[0] === "project" ? "add" : args[1];
const reply = JSON.parse(readFileSync(join(here, "mock.json"), "utf8"))[key] ?? {};
const stdin = await Bun.stdin.text();
const started = Date.now();
if (reply.sleep) await Bun.sleep(reply.sleep);
if (reply.insert) {
  const { Database } = require("bun:sqlite");
  const db = new Database(reply.insert.db);
  db.run("INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at) VALUES (?, 't', ?, '', '')", [reply.insert.id, reply.insert.root]);
  db.close();
}
appendFileSync(join(here, "calls"), JSON.stringify({ args, stdin, env: Object.keys(process.env), started, ended: Date.now() }) + "\\n");
if (reply.stdout !== undefined) process.stdout.write(typeof reply.stdout === "string" ? reply.stdout : JSON.stringify(reply.stdout));
if (reply.stderr) process.stderr.write(reply.stderr);
process.exitCode = reply.exit ?? 0;
`, { mode: 0o700 });
  let fixture: Fixture = {};
  const reply = (next: Fixture) => {
    fixture = { ...fixture, ...next };
    writeFileSync(join(dir, "mock.json"), JSON.stringify(fixture));
  };
  reply({});
  return {
    cli, reply,
    calls: (): { args: string[]; stdin: string; env: string[]; started: number; ended: number }[] =>
      existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [],
  };
}

function stateDb(path: string, rows: [string, string, string | null, string | null][] = []) {
  const db = new Database(path);
  db.exec(`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, created_at TEXT, updated_at TEXT,
    deleted_at TEXT, pinned_at TEXT, archived_at TEXT)`);
  for (const [id, root, deleted, archived] of rows) {
    db.run("INSERT INTO projection_projects VALUES (?, 't', ?, '', '', ?, NULL, ?)", [id, root, deleted, archived]);
  }
  db.close();
  return path;
}

const row = (threadId: string, projectId: string, title: string, updatedAt = "2026-11-28T10:00:00Z") =>
  ({ threadId, projectId, title, link: `t3://thread/${threadId}`, status: "completed", createdAt: "2026-11-27T10:00:00Z", updatedAt, pinned: false });

describe("t3 CLI wrapper", () => {
  function wrapper(extra: { baseDir?: string; readTimeoutMs?: number; model?: { t3_provider?: string; t3_model?: string } } = {}) {
    const dir = temp();
    const fake = fakeT3(dir);
    const t3 = createT3Cli({
      cli: () => fake.cli, env: () => buildChildEnv({ ...process.env, PATH: process.env.PATH, TEST_SECRET: "leak" }),
      baseDir: () => extra.baseDir, readTimeoutMs: extra.readTimeoutMs, model: () => extra.model,
    });
    return { dir, fake, t3 };
  }

  test("start uses the provider and model the config names", async () => {
    const configured = wrapper({ model: { t3_provider: "codex", t3_model: "gpt-6.1-sol" } });
    configured.fake.reply({ start: { stdout: { threadId: "t9", projectId: "p1", runId: "r" } } });
    await configured.t3.start("p1", "x");
    expect(configured.fake.calls()[0]?.args).toEqual(["thread", "start", "p1", "-", "--provider", "codex", "--model", "gpt-6.1-sol", "--json"]);
  });

  test("list, show, send and start use argv only, spoken text via stdin, and Zod-validated JSON", async () => {
    const { fake, t3 } = wrapper({ baseDir: "/tmp/t3-base" });
    fake.reply({
      list: { stdout: [row("t1", "p1", "Release notes"), { ...row("t2", "p1", "Other"), extra: 1 }] },
      show: { stdout: { thread: { threadId: "t1", activeRunId: null, pendingRequestCount: 1, archived: false, worktreePath: null }, messages: [{ role: "user", runId: "r", text: "hi" }] } },
      send: { stdout: { threadId: "t1", messageId: "m", runId: "r", status: "running", delivery: "queued" } },
      start: { stdout: { threadId: "t9", projectId: "p1", runId: "r" } },
    });
    expect((await t3.listThreads("p1")).map((item) => item.threadId)).toEqual(["t1", "t2"]);
    expect((await t3.showThread("t1", 20)).messages).toEqual([{ role: "user", runId: "r", text: "hi" }]);
    expect((await t3.send("t1", "secret words; rm -rf")).threadId).toBe("t1");
    expect((await t3.start("p1", "build it")).threadId).toBe("t9");
    const calls = fake.calls();
    expect(calls.map((call) => call.args)).toEqual([
      ["thread", "list", "--project", "p1", "--json", "--base-dir", "/tmp/t3-base"],
      ["thread", "show", "t1", "--messages", "20", "--json", "--base-dir", "/tmp/t3-base"],
      ["thread", "send", "t1", "-", "--json", "--base-dir", "/tmp/t3-base"],
      ["thread", "start", "p1", "-", "--provider", "claudeAgent", "--model", "claude-opus-5-5", "--json", "--base-dir", "/tmp/t3-base"],
    ]);
    expect(calls[2]?.stdin).toBe("secret words; rm -rf");
    expect(calls.every((call) => !call.env.includes("TEST_SECRET"))).toBe(true);
  });

  test("malformed JSON, timeouts, not running and a missing CLI map to pre- or post-submission failures", async () => {
    const { fake, t3 } = wrapper({ readTimeoutMs: 1500 });
    const failure = async (work: Promise<unknown>) => {
      try {
        await work;
      } catch (error) {
        if (error instanceof T3Error) return { kind: error.kind, submitted: error.submitted };
      }
      throw new Error("expected T3Error");
    };
    fake.reply({ list: { stdout: "not json" }, send: { stdout: "{\"nope\":1}" } });
    expect(await failure(t3.listThreads("p1"))).toEqual({ kind: "malformed", submitted: false });
    expect(await failure(t3.send("t1", "x"))).toEqual({ kind: "malformed", submitted: true });
    fake.reply({ list: { sleep: 5000, stdout: [] }, send: { sleep: 5000, stdout: {} } });
    expect(await failure(t3.listThreads("p1"))).toEqual({ kind: "timeout", submitted: false });
    expect(await failure(t3.send("t1", "x", undefined, 300))).toEqual({ kind: "timeout", submitted: true });
    fake.reply({ send: { exit: 1, stderr: "No running T3 Code server uses /x. Start T3 Code, then retry." } });
    expect(await failure(t3.send("t1", "x"))).toEqual({ kind: "not_running", submitted: false });
    fake.reply({ send: { exit: 1, stderr: "Thread t1 was not found." } });
    expect(await failure(t3.send("t1", "x"))).toEqual({ kind: "failed", submitted: false });
    fake.reply({ start: { exit: 1, stderr: "T3 Code server is unreachable: socket hang up" } });
    expect(await failure(t3.start("p1", "x"))).toEqual({ kind: "failed", submitted: true });
    const missing = createT3Cli({ cli: () => null, env: () => ({}) });
    expect(await failure(missing.listThreads("p1"))).toEqual({ kind: "unavailable", submitted: false });
  });

  test("runs at most two t3 processes at once", async () => {
    const { fake, t3 } = wrapper();
    fake.reply({ list: { sleep: 200, stdout: [] } });
    await Promise.all([1, 2, 3, 4].map(() => t3.listThreads("p1")));
    const calls = fake.calls();
    const overlap = Math.max(...calls.map((call) => calls.filter((other) => other.started < call.ended && other.ended > call.started).length));
    expect(calls).toHaveLength(4);
    expect(overlap).toBeLessThanOrEqual(2);
  });
});

describe("project binding", () => {
  test("binds exact workspace roots only, ignores deleted/archived rows and an enclosing project", () => {
    const root = temp();
    const privat = join(root, "privat");
    const alpha = join(privat, "alpha");
    const beta = join(privat, "beta");
    for (const dir of [alpha, beta]) mkdirSync(dir, { recursive: true });
    const db = stateDb(join(root, "state.sqlite"), [
      ["p-privat", privat, null, null], ["p-beta-old", beta, "2026", null], ["p-beta-arch", beta, null, "2026"],
    ]);
    const bindings = bindRoots([privat, alpha, beta], db, root);
    expect(bindings.get(privat)).toEqual({ root: privat, status: "verified", projectId: "p-privat" });
    expect(bindings.get(alpha)?.status).toBe("missing");
    expect(bindings.get(beta)?.status).toBe("missing");
  });

  test("schema drift, a missing database and duplicate roots leave bindings unverified", () => {
    const root = temp();
    const drift = new Database(join(root, "drift.sqlite"));
    drift.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT)");
    drift.close();
    expect(readT3Projects(join(root, "drift.sqlite"))).toEqual({ ok: false, reason: "Unsupported T3 state database schema" });
    expect(bindRoots([root], join(root, "none.sqlite")).get(root)?.status).toBe("unverified");
    const dup = stateDb(join(root, "dup.sqlite"), [["a", root, null, null], ["b", root, null, null]]);
    expect(bindRoots([root], dup, root).get(root)).toMatchObject({ status: "unverified", reason: "Several T3 projects use this folder" });
  });
});

function dispatchHarness(options: { webhook?: boolean; cli?: boolean; noProjects?: boolean; onStarted?: () => void; startsBlocked?: boolean } = {}) {
  const root = temp();
  const privat = join(root, "privat");
  const alpha = join(privat, "alpha");
  const gamma = join(privat, "gamma");
  for (const dir of [alpha, gamma, join(root, "state")]) mkdirSync(dir, { recursive: true });
  const dbPath = stateDb(join(root, "statev2.sqlite"), options.noProjects ? [] : [["p-privat", privat, null, null], ["p-alpha", alpha, null, null]]);
  const settings = loadValidated({ version: 1, roots: { privat }, threads: { t3_state_db: dbPath } }, { version: 1, routes: [
    { id: "alpha", root_path: alpha }, { id: "gamma", root_path: gamma },
  ] }, root);
  const fake = fakeT3(join(root, "state"));
  fake.reply({
    list: { stdout: [row("t-notes", "p-privat", "Release notes"), row("t-plan", "p-alpha", "Release plan"), row("t-login", "p-alpha", "Login bug")] },
    send: { stdout: { threadId: "x", messageId: "m", runId: "r", status: "running", delivery: "started" } },
    start: { stdout: { threadId: "t-new", projectId: "p-alpha", runId: "r" } },
  });
  const db = openState(join(root, "state"));
  cleanups.push(() => db.close());
  let cli = options.cli ?? true;
  const t3 = createT3Cli({ cli: () => cli ? fake.cli : null, env: () => buildChildEnv() });
  const service = createThreadService({ db, settings: () => settings, t3, homeDir: root, available: () => cli, onStarted: options.onStarted, startsBlocked: options.startsBlocked });
  const events: SseEvent[] = [];
  const scripts: string[][] = [];
  const posts: string[] = [];
  const dispatcher = createVoiceDispatcher({
    settings: () => settings, homeDir: root, socketPath: join(root, "state", "pa.sock"), paBin: () => "/opt/pa/bin/pa",
    secrets: () => options.webhook ? { t3_webhook_url: "https://t3.example.test/hook", t3_webhook_secret: "s" } : {},
    resolveCli: () => "/usr/local/bin/claude", notify: (event) => events.push(event), threadDeadlineMs: 2000,
    osascript: async (args) => {
      scripts.push(args);
      return true;
    },
    fetch: async (url) => {
      posts.push(url);
      return new Response(null, { status: 202 });
    },
    threads: { service, t3, available: () => cli },
  });
  return { root, privat, alpha, gamma, dbPath, fake, t3, service, dispatcher, events, scripts, posts, db, setCli: (value: boolean) => { cli = value; } };
}

describe("voice dispatch thread targets", () => {
  test("target table: unique title, ambiguity, continue, alias, pinned and default", async () => {
    const h = dispatchHarness();
    await h.service.refresh();
    const send = async (text: string) => h.dispatcher.dispatch(text);

    expect(await send("thread login bug, fix it")).toEqual({
      route: "alpha", status: "queued", message: "Sent to Login bug", thread: { id: "t-login", title: "Login bug", root: h.alpha, created: false },
    });
    const ambiguous = await send("thread release: ship");
    expect(ambiguous).toMatchObject({ status: "rejected" });
    expect(ambiguous.message).toContain("Release notes");
    expect(ambiguous.message).toContain("Release plan");
    expect(await send("thread nothing, x")).toMatchObject({ status: "rejected", message: 'No thread matches "nothing"' });
    expect(await send("weiter: and the tests")).toMatchObject({ status: "queued", thread: { id: "t-login" } });
    expect(await send("Noch was, one more")).toMatchObject({ status: "queued", thread: { id: "t-login" } });
    expect(await send("alpha: build the page")).toMatchObject({
      route: "alpha", status: "queued", thread: { id: "t-new", title: "build the page", root: h.alpha, created: true },
    });
    expect(await send("what is on my plate")).toMatchObject({ route: null, status: "queued", thread: { id: "t-new", root: h.privat, created: true } });
    h.service.setVoiceTarget("t-notes");
    expect(await send("what is on my plate")).toMatchObject({ status: "queued", thread: { id: "t-notes", created: false } });

    const calls = h.fake.calls().filter((call) => call.args[0] === "thread" && call.args[1] !== "list");
    expect(calls.map((call) => call.args.slice(0, 3))).toEqual([
      ["thread", "send", "t-login"], ["thread", "send", "t-login"], ["thread", "send", "t-login"],
      ["thread", "start", "p-alpha"], ["thread", "start", "p-privat"], ["thread", "send", "t-notes"],
    ]);
    expect(calls.map((call) => call.stdin)).toEqual(["fix it", "and the tests", "one more", "build the page", "what is on my plate", "what is on my plate"]);
    expect(h.scripts).toHaveLength(0);
  });

  test("continue without a target is rejected and a missing root is added to T3 on first use", async () => {
    const h = dispatchHarness();
    await h.service.refresh();
    expect(await h.dispatcher.dispatch("continue, more")).toMatchObject({ status: "rejected" });
    h.fake.reply({ add: { insert: { db: h.dbPath, id: "p-gamma", root: h.gamma } }, start: { stdout: { threadId: "t-g", projectId: "p-gamma", runId: null } } });
    expect(await h.dispatcher.dispatch("gamma: set up")).toMatchObject({ status: "queued", thread: { id: "t-g", root: h.gamma, created: true } });
    const calls = h.fake.calls().map((call) => call.args.slice(0, 3));
    expect(calls).toContainEqual(["project", "add", h.gamma]);
    expect(calls).toContainEqual(["thread", "start", "p-gamma"]);
  });

  test("post-submission failures are unknown without webhook replay; pre-submission failures fall back", async () => {
    const h = dispatchHarness({ webhook: true });
    await h.service.refresh();
    h.fake.reply({ send: { stdout: "garbage" } });
    const unknown = await h.dispatcher.dispatch("thread login, retry");
    expect(unknown).toMatchObject({ status: "unknown", thread: { id: "t-login" } });
    expect(unknown.message).toContain(UNKNOWN_DELIVERY_NOTICE);
    h.fake.reply({ start: { exit: 1, stderr: "connection closed" } });
    expect(await h.dispatcher.dispatch("alpha: new")).toMatchObject({ status: "unknown" });
    expect(h.posts).toHaveLength(0);
    expect(h.events.some((event) => event.type === "hud.alert" && event.level === "warning")).toBe(true);
    h.fake.reply({ send: { exit: 1, stderr: "No running T3 Code server uses /x." } });
    const fallback = await h.dispatcher.dispatch("thread login, again");
    expect(fallback).toMatchObject({ status: "queued" });
    expect(fallback.message).toStartWith("T3 Code not running — ");
    expect(h.posts).toEqual(["https://t3.example.test/hook"]);
  });

  test("without the t3 CLI the legacy webhook path is used", async () => {
    const h = dispatchHarness({ webhook: true, cli: false });
    await h.service.refresh();
    expect(await h.dispatcher.dispatch("alpha: build")).toMatchObject({ status: "queued", route: "alpha", message: "Queued for T3 (alpha)" });
    expect(h.fake.calls()).toHaveLength(0);
  });
});

describe("t3 CLI discovery", () => {
  test("a t3 CLI installed after startup is picked up on the next list without waiting for the refresh timer", async () => {
    const h = dispatchHarness({ cli: false, noProjects: true });
    expect(await h.service.list()).toMatchObject({ available: false, message: "t3 CLI not found" });
    h.setCli(true);
    expect(await h.service.list()).toMatchObject({ available: true, message: null });
  });
});

describe("categories and voice target", () => {
  test("categories are per project, assignments reject another project's category, deletes unassign", async () => {
    const h = dispatchHarness();
    await h.service.refresh();
    const general = h.service.createCategory("p-alpha", "Bugs");
    const other = h.service.createCategory("p-privat", "Notes");
    expect(() => h.service.createCategory("p-alpha", "bugs")).toThrow("already exists");
    expect(() => h.service.createCategory("p-unbound", "X")).toThrow("not bound");
    h.service.assignCategory("t-login", general.id);
    expect(() => h.service.assignCategory("t-login", other.id)).toThrow("another project");
    expect(h.service.updateCategory(general.id, { name: "Bug fixes", sortOrder: 5 })).toMatchObject({ name: "Bug fixes", sortOrder: 5 });
    let alpha = (await h.service.list()).projects.find((project) => project.projectId === "p-alpha");
    expect(alpha?.threads.find((thread) => thread.id === "t-login")?.categoryId).toBe(general.id);
    expect(alpha?.categories.map((category) => category.name)).toEqual(["Bug fixes"]);
    h.service.deleteCategory(general.id);
    alpha = (await h.service.list()).projects.find((project) => project.projectId === "p-alpha");
    expect(alpha?.threads.find((thread) => thread.id === "t-login")?.categoryId).toBeNull();
    expect(h.service.setVoiceTarget("t-plan")).toMatchObject({ threadId: "t-plan", root: h.alpha });
    expect((await h.service.list()).voiceTarget?.threadId).toBe("t-plan");
    expect(() => h.service.setVoiceTarget("t-none")).toThrow("Unknown thread");
    expect(h.service.setVoiceTarget(null)).toBeNull();
  });

  test("thread detail maps status from status and pendingRequestCount, unknown -> idle", async () => {
    const h = dispatchHarness();
    await h.service.refresh();
    h.fake.reply({ show: { stdout: { thread: { threadId: "t-login", projectId: "p-alpha", status: "weird", pendingRequestCount: 0 }, messages: [] } } });
    expect((await h.service.detail("t-login")).thread.status).toBe("idle");
    h.fake.reply({ show: { stdout: { thread: { threadId: "t-login", projectId: "p-alpha", status: "running", pendingRequestCount: 2 }, messages: [{ role: "assistant", text: "?" }] } } });
    expect(await h.service.detail("t-login")).toMatchObject({ thread: { status: "waiting", title: "Login bug" }, messages: [{ role: "assistant", text: "?" }] });
    h.fake.reply({ show: { stdout: { thread: { threadId: "t-x", projectId: "p-foreign" }, messages: [] } } });
    await expect(h.service.detail("t-x")).rejects.toThrow("not bound");
  });
});

const statuses = async (h: ReturnType<typeof dispatchHarness>) =>
  Object.fromEntries((await h.service.list()).projects.flatMap((project) => project.threads).map((thread) => [thread.id, thread.status]));
const showReply = (pendingRequestCount: number, status = "running") =>
  ({ stdout: { thread: { threadId: "t-plan", projectId: "p-alpha", status, pendingRequestCount }, messages: [] } });

test("the thread index publishes before pending-request probes answer", async () => {
  const h = dispatchHarness();
  h.fake.reply({ list: { stdout: [{ ...row("t-plan", "p-alpha", "Release plan"), status: "running" }] }, show: { ...showReply(1), sleep: 1500 } });
  const started = Date.now();
  await h.service.refresh();
  expect(Date.now() - started).toBeLessThan(1000);
  expect((await statuses(h))["t-plan"]).toBe("running");
  await h.service.checkPending();
  expect((await statuses(h))["t-plan"]).toBe("waiting");
});

test("pending-request probes reach every running thread in turn", async () => {
  const h = dispatchHarness();
  const ids = Array.from({ length: 9 }, (_, i) => `t-run${i}`);
  h.fake.reply({ list: { stdout: ids.map((id) => ({ ...row(id, "p-alpha", id), status: "running" })) }, show: showReply(1) });
  await h.service.refresh();
  await h.service.checkPending();
  expect((await statuses(h))["t-run8"]).toBe("running");
  await h.service.refresh();
  await h.service.checkPending();
  expect(Object.values(await statuses(h)).filter((status) => status === "waiting")).toHaveLength(9);
});

test("waiting clears when a probe finds no pending request or the thread stops running", async () => {
  const h = dispatchHarness();
  h.fake.reply({ list: { stdout: [{ ...row("t-plan", "p-alpha", "Release plan"), status: "running" }] }, show: showReply(1) });
  await h.service.refresh();
  await h.service.checkPending();
  expect((await statuses(h))["t-plan"]).toBe("waiting");
  h.fake.reply({ show: showReply(0) });
  await h.service.refresh();
  await h.service.checkPending();
  expect((await statuses(h))["t-plan"]).toBe("running");
  h.fake.reply({ show: showReply(1) });
  await h.service.refresh();
  await h.service.checkPending();
  h.fake.reply({ list: { stdout: [row("t-plan", "p-alpha", "Release plan")] } });
  await h.service.refresh();
  expect((await statuses(h))["t-plan"]).toBe("completed");
});

test("thread API routes map service errors to HTTP codes", async () => {
  const h = dispatchHarness();
  await h.service.refresh();
  const events = createEventHub();
  cleanups.push(() => events.close());
  const secrets = createSecretsStore({});
  const handler = createApi({
    db: h.db, settings: {} as SettingsStore, watcher: {} as OpenWhisprWatcher, dispatcher: h.dispatcher, secrets, events, homeDir: h.root,
    resolveCli: () => null, paBin: () => null, threads: h.service,
  });
  const call = (method: string, path: string, body?: unknown) => handler(new Request(`http://localhost${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  }), { timeout: () => {} });
  const list = await (await call("GET", "/api/threads")).json();
  expect(list.projects.map((p: { binding: string }) => p.binding)).toEqual(["verified", "verified", "missing"]);
  const created = await call("POST", "/api/thread-categories", { projectId: "p-privat", name: "Ideas" });
  expect(created.status).toBe(201);
  const { id } = await created.json();
  expect((await call("PUT", "/api/threads/t-login/category", { categoryId: id })).status).toBe(409);
  expect((await call("PUT", "/api/threads/t-notes/category", { categoryId: id })).status).toBe(200);
  expect((await call("PATCH", `/api/thread-categories/${id}`, { name: "Later" })).status).toBe(200);
  expect(await (await call("POST", "/api/threads/t-notes/messages", { text: "hello" })).json()).toEqual({ status: "queued", threadId: "t-notes", message: "Sent to Release notes" });
  expect((await call("POST", "/api/threads/t-none/messages", { text: "hello" })).status).toBe(404);
  expect(await (await call("PUT", "/api/threads/voice-target", { threadId: "t-plan" })).json()).toMatchObject({ voiceTarget: { threadId: "t-plan" } });
  expect((await call("DELETE", `/api/thread-categories/${id}`)).status).toBe(200);
  expect((await call("POST", "/api/threads", { root: "/elsewhere", text: "x" })).status).toBe(404);
});

test("a sandboxed backend reads T3 but refuses every T3 write with a typed error", async () => {
  const h = dispatchHarness({ webhook: true });
  const saved = process.env.PA_SANDBOX_ROOT;
  process.env.PA_SANDBOX_ROOT = join(h.root, "sandbox");
  cleanups.push(() => {
    if (saved === undefined) delete process.env.PA_SANDBOX_ROOT;
    else process.env.PA_SANDBOX_ROOT = saved;
  });
  await h.service.refresh();
  expect((await h.service.list()).projects.flatMap((p) => p.threads).length).toBeGreaterThan(0);
  const handler = createApi({
    db: h.db, settings: {} as SettingsStore, watcher: {} as OpenWhisprWatcher, dispatcher: h.dispatcher, secrets: createSecretsStore({}),
    events: createEventHub(), homeDir: h.root, resolveCli: () => null, paBin: () => null, threads: h.service,
  });
  const post = (path: string, body: unknown) => handler(new Request(`http://localhost${path}`, {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  }), { timeout: () => {} });
  for (const response of [await post("/api/threads/t-notes/messages", { text: "x" }), await post("/api/threads", { root: h.gamma, text: "x" })]) {
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("SANDBOXED");
  }
  for (const text of ["thread login, x", "alpha: x", "anything"]) {
    expect(await h.dispatcher.dispatch(text)).toMatchObject({ status: "rejected", message: expect.stringContaining("sandbox") });
  }
  await expect(h.t3.addProject(h.gamma)).rejects.toMatchObject({ kind: "sandboxed" });
  expect(h.fake.calls().filter((call) => call.args[1] !== "list" && call.args[1] !== "show")).toEqual([]);
  expect(h.posts).toEqual([]);
});

describe("t3 background slot", () => {
  test("a finished reader hands its slot to the next waiter, never to a newcomer", async () => {
    const t3 = createT3Cli({ cli: () => null, env: () => ({}) });
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = t3.background(() => held);
    const waiter = t3.background(async () => { order.push("waiter"); });
    let newcomer: Promise<void> | undefined;
    void first.then(() => {});
    release();
    queueMicrotask(() => {
      newcomer = t3.background(async () => { order.push("newcomer"); });
    });
    await Promise.all([first, waiter]);
    await newcomer;
    expect(order).toEqual(["waiter", "newcomer"]);
  });
});

describe("thread start notice", () => {
  test("waits for an index read begun after the start, even when one was already running", async () => {
    let announced!: () => void;
    const done = new Promise<void>((resolve) => { announced = resolve; });
    const h = dispatchHarness({ onStarted: () => announced() });
    h.fake.reply({ list: { stdout: [row("t-plan", "p-alpha", "Release plan")], sleep: 150 } });
    const running = h.service.refresh();
    const started = await h.service.startThread(h.alpha, "build it");
    expect(started).toMatchObject({ status: "queued", threadId: "t-new" });
    await done;
    await running;
    const calls = h.fake.calls();
    const start = calls.find((call) => call.args[1] === "start")!;
    expect(calls.some((call) => call.args[1] === "list" && call.started >= start.ended)).toBe(true);
  });
});

describe("sandboxed backend", () => {
  test("never starts a thread or registers a folder with T3, and says threads start from the main app", async () => {
    const h = dispatchHarness({ startsBlocked: true });
    await expect(h.service.startThread(h.alpha, "build it")).rejects.toThrow(THREADS_MAIN_APP_ONLY);
    await expect(h.service.ensureBound(h.gamma)).rejects.toThrow(THREADS_MAIN_APP_ONLY);
    expect(await h.dispatcher.dispatch("gamma: set up")).toMatchObject({ message: expect.stringContaining(THREADS_MAIN_APP_ONLY) });
    expect(h.fake.calls().filter((call) => call.args[1] === "start" || call.args[1] === "add")).toEqual([]);
  });
});
