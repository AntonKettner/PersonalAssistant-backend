import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApiError, ApiErrorSchema, DoctorResponseSchema, HealthResponseSchema, HistoryResponseSchema, InboxResponseSchema, ListTidyResponseSchema,
  MeetingActionsResponseSchema, MeetingDetailResponseSchema, ProvidersResponseSchema, RoutesResponseSchema, type SseEvent, TodosResponseSchema, type WorkChangeScope,
} from "@pa/shared";
import { stringify } from "yaml";
import { createEventHub } from "../src/api/events";
import { createApi, MAX_BODY_BYTES, serveApi } from "../src/api/server";
import { CACHE_FILE, createChatWishes, WISHES_DIR, WISHES_FILE, type WishesDiscovery } from "../src/automations/chatWishes";
import { indexLogEvents } from "../src/core/activityIndex";
import { readProjectLog } from "../src/core/activityLog";
import { PA_CONFIG_FILE } from "../src/core/fileMap";
import { type Complete, createProviderRunner, ProviderError } from "../src/core/providers";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings } from "../src/core/settings";
import { openState, setKv } from "../src/core/state";
import { createOpenWhisprReader } from "../src/ingest/openwhispr/db";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { createVoiceDispatcher } from "../src/voice/dispatch";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function manualStore() {
  const added: { name: string; root: string }[] = [];
  return {
    list: () => added,
    add: (name: string, root: string) => added.some((item) => item.root === root) ? "exists" as const : (added.push({ name, root }), "ok" as const),
    remove: (root: string) => added.splice(added.findIndex((item) => item.root === root), 1).length > 0,
    admits: () => true,
  };
}
function temp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pa-api-")));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function harness(wishes?: { complete: Complete; discoveryFails: () => boolean }, meetingComplete?: Complete) {
  const root = temp();
  const stateDir = join(root, "state");
  const configDir = join(root, "config");
  const alpha = join(root, "alpha");
  for (const dir of [stateDir, configDir, alpha, join(stateDir, "inbox")]) mkdirSync(dir, { recursive: true });
  const configPath = join(configDir, "config.yaml");
  const routesPath = join(configDir, "routes.yaml");
  writeFileSync(configPath, stringify({ version: 1, roots: { privat: root }, openwhispr: { db_path: join(root, "no-openwhispr.db") } }));
  writeFileSync(routesPath, stringify({ version: 1, routes: [{ id: "alpha", root_path: alpha, tags: ["web"] }] }));
  const seen: SseEvent[] = [];
  const hub = createEventHub();
  const notify = (event: SseEvent) => {
    seen.push(event);
    hub.notify(event);
  };
  const changed: WorkChangeScope[][] = [];
  const events = { ...hub, notify, workChanged: (scopes: readonly WorkChangeScope[]) => {
    changed.push([...scopes]);
    hub.workChanged(scopes);
  } };
  const settings = loadSettings({ configDir, stateDir, homeDir: root }, () => {}, notify);
  const db = openState(stateDir);
  const providers = createProviderRunner({ db, config: () => settings.get().config });
  const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => settings.get().routes.routes });
  const watcher = createOpenWhisprWatcher({ db, settings, read,
    providers: meetingComplete ? { ...providers, complete: meetingComplete } : providers,
    stateDir, homeDir: root, notify, micInUse: async () => [] });
  const secrets = createSecretsStore({ PA_TEST_MODE: "1", PA_TEST_SONIOX_API_KEY: "k", PA_TEST_T3_WEBHOOK_URL: "https://t3.example.test/hook" });
  const scripts: string[][] = [];
  const socket = join(stateDir, "pa.sock");
  const logs: { path: string; status: number }[] = [];
  const dispatcher = createVoiceDispatcher({ socketPath: socket,
    settings: settings.get, secrets: secrets.get, paBin: () => "/opt/pa/bin/pa", resolveCli: (cli) => `/usr/local/bin/${cli}`,
    notify, homeDir: root, osascript: async (args) => {
      scripts.push(args);
      return true;
    },
  });
  const discover: WishesDiscovery = () => wishes?.discoveryFails() ? { ok: false, reason: "t3_discovery" } : {
    ok: true, projects: [
      { projectId: "alpha", name: "Alpha Project", root: alpha },
      { projectId: "excluded", name: "Excluded", root: join(root, "excluded") },
    ],
  };
  const chatWishes = wishes && createChatWishes({
    db, discover, manual: manualStore(), providers: { ...providers, complete: wishes.complete }, t3: { listThreads: async () => [], showThread: async () => ({ thread: {}, messages: [] }) },
    config: () => settings.get().config.automations.chat_wishes,
  });
  const server = serveApi(socket, createApi({
    db, settings, watcher, dispatcher, secrets, events, homeDir: root, resolveCli: () => null, paBin: () => "/opt/pa/bin/pa",
    log: ({ path, status }) => logs.push({ path, status }), chatWishes,
  }));
  cleanups.push(async () => {
    events.close();
    await server.stop(true);
    db.close();
  });
  const call = (path: string, init: RequestInit = {}) => fetch(`http://localhost${path}`, { ...init, unix: socket });
  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, { method, body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  return { root, alpha, stateDir, configPath, routesPath, socket, db, settings, watcher, seen, changed, scripts, logs, call, send, chatWishes };
}

async function expectError(response: Response, status: number, code: ApiError["error"]["code"]) {
  expect(response.status).toBe(status);
  expect(ApiErrorSchema.parse(await response.json()).error.code).toBe(code);
}

describe("pa.sock API", () => {
  test("todos lists each project's todos file with the meeting it came from", async () => {
    const h = harness();
    mkdirSync(join(h.alpha, ".todos"));
    writeFileSync(join(h.alpha, ".todos", "README.md"), "- [ ] Ship it <!-- pa:n7 -->\n- [x] Done already\n");
    h.db.run(`INSERT INTO note_sync_state (note_id, title, note_created_at, status, transcript_sha256, last_seen_change_at, updated_at)
      VALUES (7, 'Weekly', '2026-12-01 10:00:00', 'done', 'sha', 1, 1)`);
    const response = await h.call("/api/todos");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ version: 1, projects: [{ projectId: "alpha", root: realpathSync(h.alpha), state: "ready", items: [
      { text: "Ship it", done: false, source: { noteId: 7, title: "Weekly", createdAt: "2026-12-01T10:00:00Z" } },
      { text: "Done already", done: true, source: null },
    ] }] });
  });

  test("todos edits need a live session and the revision they were made against", async () => {
    const h = harness();
    mkdirSync(join(h.alpha, ".todos"));
    const file = join(h.alpha, ".todos", "README.md");
    writeFileSync(file, "- [ ] Ship it <!-- pa:n7 -->\n");
    const list = async () => (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const { root, revision } = (await list()).projects[0]!;
    const session = "todo-session-1";
    const edit = { type: "set", line: 1, current: "Ship it", done: true };
    const send = (body: object) => h.send("POST", "/api/todos/items", { root, session, revision, edit, ...body });
    expect(await (await send({})).json()).toEqual({ error: "not_editing" });
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(409);
    expect((await send({ root: "/elsewhere" })).status).toBe(404);
    expect((await send({ edit: { type: "add", text: "x <!-- pa:n1 -->" } })).status).toBe(422);
    expect((await send({ edit: { type: "set", line: 1, current: "Ship it" } })).status).toBe(400);
    expect(await (await send({})).json()).toEqual({ ok: true });
    const afterTick = readFileSync(file, "utf8");
    expect(afterTick).toMatch(/^- \[x\] Ship it <!-- pa id=[0-9a-f]{8} n=7 -->\n$/);
    const stale = await send({ edit: { type: "add", text: "Next" } });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "stale" }]);
    const next = await (await send({ revision: (await list()).projects[0]!.revision, edit: { type: "add", text: "Next" } })).json();
    expect(next).toEqual({ ok: true, itemId: expect.stringMatching(/^[0-9a-f]{8}$/), file: ".todos/README.md" });
    expect(readFileSync(file, "utf8")).toContain(`- [ ] Next <!-- pa id=${next.itemId} -->`);
    expect(readFileSync(file, "utf8")).toMatch(/^- \[x\] Ship it <!-- pa id=[0-9a-f]{8} n=7 -->\n- \[ \] Next <!-- pa id=[0-9a-f]{8} -->\n$/);
    expect(await (await send({ revision: (await list()).projects[0]!.revision, edit: { type: "add", text: "Filed", category: "infra" } })).json()).toMatchObject({ ok: true, file: ".todos/README.md" });
    expect(readFileSync(file, "utf8")).toMatch(/\n- \[ \] Filed <!-- pa id=[0-9a-f]{8} cat=infra -->\n$/);
    expect((await send({ edit: { type: "add", text: "x", category: "nope" } })).status).toBe(400);
    expect((await h.send("POST", "/api/todos/edit/touch", { session })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/end", { session })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/touch", { session })).status).toBe(409);
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const outside = join(temp(), "todos.md");
    writeFileSync(outside, "- [ ] Elsewhere\n");
    rmSync(file);
    symlinkSync(outside, file);
    const refused = await send({ revision: "0".repeat(16), edit: { type: "set", line: 1, current: "Elsewhere", done: true } });
    expect([refused.status, await refused.json()]).toEqual([422, { error: "unsupported" }]);
    expect(readFileSync(outside, "utf8")).toBe("- [ ] Elsewhere\n");
    const inside = join(h.alpha, "README.md");
    writeFileSync(inside, "- [ ] Project readme\n");
    rmSync(file);
    symlinkSync("../README.md", file);
    expect((await list()).projects[0]).toMatchObject({ state: "ready", editable: false });
    const redirected = await send({ revision: "0".repeat(16), edit: { type: "set", line: 1, current: "Project readme", done: true } });
    expect([redirected.status, await redirected.json()]).toEqual([422, { error: "unsupported" }]);
    expect(readFileSync(inside, "utf8")).toBe("- [ ] Project readme\n");
  });

  test("chat wishes shows cache-only projects and shares the fold guard with the timer", async () => {
    const model = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    let discoveryFails = false;
    const threadId = "mcp:95f23540-1de5-4b12-94e0-1e161bcbea91";
    const link = `https://app.t3.codes/threads/10e0146d-b60d-4d8c-aece-7014754f638d/${encodeURIComponent(threadId)}`;
    const complete: Complete = async (_task, prompt, schema) => {
      calls++;
      started.resolve();
      await model.promise;
      const entryId = /^### Entry (\S+)/m.exec(prompt)?.[1] ?? "cache_missing";
      return {
        data: schema.parse({
          items: [{
            kind: "wish.add",
            entryId,
            quote: "pending work",
            ref: null,
            id: null,
            file: null,
            heading: null,
            text: "pending work",
            status: "open",
            requester: "user",
            owner: null,
            due: null,
            waiting_for_user: null,
            wish_ids: null,
            coverage: null,
            category: null,
          }],
        }),
        providerId: "anthropic",
        model: "fixture",
      };
    };
    const h = harness({ complete, discoveryFails: () => discoveryFails });
    const path = "/api/chat-wishes";
    const requestFold = (root: string) => h.send("POST", `${path}/fold`, { root });
    const dir = join(h.alpha, WISHES_DIR);
    mkdirSync(dir);
    const cache = join(dir, CACHE_FILE);
    const at = new Date().toISOString();
    writeFileSync(cache, `\n<!-- chat-wishes entry -->\n## ${at} · User message · pending work (${threadId}) · <${link}>\n\npending work\n`);
    setKv(h.db, `automations.chat_wishes.fold.${h.alpha}`, String(Date.now()));
    const initial = await h.call(path);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      version: 1, enabled: true, intervalMin: 30, discoveryError: null,
      projects: [{
        projectId: "alpha", name: "Alpha Project", root: h.alpha, eligible: true,
        list: { state: "missing", updatedAt: null, sections: [], counts: { open: 0, partly: 0, done: 0, none: 0 } },
        cache: { pending: 1, oldestAt: at }, merge: { running: false, lastSuccessAt: null },
        health: "queued", healthReason: null,
      }],
    });
    const excluded = join(h.root, "excluded");
    await h.settings.patchConfig((raw) => ({ ...raw, automations: { chat_wishes: { exclude_roots: [excluded] } } }));
    for (const root of ["", excluded, `${h.alpha}/../alpha`, join(h.root, "unknown")]) {
      const response = await requestFold(root);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "unknown_root" });
    }
    discoveryFails = true;
    expect(await (await h.call(path)).json()).toMatchObject({ discoveryError: "t3_discovery", projects: [] });
    discoveryFails = false;

    const response = await requestFold(h.alpha);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    await started.promise;
    let scheduledFinished = false;
    const scheduled = h.chatWishes?.fold().then(() => { scheduledFinished = true; });
    try {
      const duplicate = await requestFold(h.alpha);
      expect(duplicate.status).toBe(202);
      expect(await duplicate.json()).toEqual({ accepted: true });
      expect(await (await h.call(path)).json()).toMatchObject({
        projects: [{ merge: { running: true, lastSuccessAt: null }, health: "merging" }],
      });
      expect(scheduledFinished).toBe(false);
    } finally {
      model.resolve();
    }
    await scheduled;
    expect(calls).toBe(1);
    expect(existsSync(join(dir, WISHES_FILE))).toBe(true);
    expect(readFileSync(cache, "utf8")).toBe("");
    expect(await (await h.call(path)).json()).toMatchObject({
      projects: [{
        list: { state: "ready", counts: { open: 1 }, sections: [{ wishes: [{ source: { threadId, title: "pending work", link } }] }] },
        cache: { pending: 0 }, health: "ok",
      }],
    });

    expect((await h.send("POST", `${path}/edit/begin`, { root: join(h.root, "unknown"), session: "session-1" })).status).toBe(404);
    expect((await h.send("POST", `${path}/edit/begin`, { root: h.alpha, session: "session-1" })).status).toBe(200);
    expect(await (await requestFold(h.alpha)).json()).toEqual({ error: "editing" });
    expect((await h.send("POST", `${path}/edit/touch`, { root: h.alpha, session: "session-1" })).status).toBe(200);
    expect((await h.send("POST", `${path}/edit/touch`, { root: h.alpha, session: "session-9" })).status).toBe(409);
    const revision = (await (await h.call(path)).json()).projects[0].list.revision;
    expect(revision).toMatch(/^[0-9a-f]{16}$/);
    const stale = await h.send("POST", `${path}/wishes`, { root: h.alpha, session: "session-1", revision: null, edit: { type: "add", sectionLine: null, status: "open", text: "x" } });
    expect(await stale.json()).toEqual({ error: "stale" });
    const added = await h.send("POST", `${path}/wishes`, { root: h.alpha, session: "session-1", revision, edit: { type: "add", sectionLine: null, status: "partly", text: "by hand" } });
    expect(added.status).toBe(200);
    const { itemId } = await added.json();
    expect(readFileSync(join(dir, WISHES_FILE), "utf8")).toContain(`- 🟡 by hand <!-- pa id=${itemId} -->\n`);
    expect((await h.send("POST", `${path}/wishes`, { root: h.alpha, session: "session-1", revision: null, edit: { type: "set", line: 1, textMd: "nope", status: "done" } })).status).toBe(409);
    expect((await h.send("POST", `${path}/wishes`, { root: h.alpha, session: "session-1", revision: null, edit: { type: "add", sectionLine: null, status: "bad", text: "x" } })).status).toBe(400);
    expect(await (await h.call(path)).json()).toMatchObject({ projects: [{ editing: true, manual: false }] });
    expect((await h.send("POST", `${path}/edit/end`, { root: h.alpha, session: "session-1" })).status).toBe(200);
    const extra = join(h.root, "extra");
    mkdirSync(extra);
    expect((await h.send("POST", `${path}/projects`, { name: "Extra", root: extra })).status).toBe(201);
    expect((await h.send("POST", `${path}/projects`, { name: "Extra", root: extra })).status).toBe(409);
    expect((await h.send("POST", `${path}/projects`, { name: "", root: join(h.root, "nope") })).status).toBe(400);
    expect(await (await h.call(path)).json()).toMatchObject({ projects: [{ root: h.alpha }, { root: realpathSync(extra), name: "Extra", manual: true, editing: false }] });
    expect((await h.send("POST", `${path}/projects/remove`, { root: realpathSync(extra) })).status).toBe(200);
    expect((await h.send("POST", `${path}/projects/remove`, { root: h.alpha })).status).toBe(404);

    await h.settings.patchConfig((raw) => ({ ...raw, automations: { chat_wishes: { enabled: false } } }));
    const disabled = await requestFold(h.alpha);
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toEqual({ error: "disabled" });
    expect(await (await h.call(path)).json()).toMatchObject({ enabled: false, projects: [{ eligible: false }] });
  });

  test("socket is 0600 from creation under a permissive umask, which is restored", async () => {
    const previous = process.umask(0);
    try {
      const h = harness();
      expect(lstatSync(h.socket).mode & 0o777).toBe(0o600);
      expect(process.umask()).toBe(0);
    } finally {
      process.umask(previous);
    }
  });

  test("bodies over the limit get a structured, logged 413 with or without content-length", async () => {
    const h = harness();
    const big = JSON.stringify({ text: "x".repeat(MAX_BODY_BYTES) });
    await expectError(await h.call("/api/voice/dispatch", { method: "POST", body: big }), 413, "PAYLOAD_TOO_LARGE");
    const chunk = new TextEncoder().encode("y".repeat(256 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    await expectError(await h.call("/api/config", { method: "PUT", body: stream }), 413, "PAYLOAD_TOO_LARGE");
    await expectError(await h.call("/api/onboarding/complete", { method: "POST", body: big }), 413, "PAYLOAD_TOO_LARGE");
    expect(h.logs).toEqual([{ path: "/api/voice/dispatch", status: 413 }, { path: "/api/config", status: 413 },
      { path: "/api/onboarding/complete", status: 413 }]);
    expect(h.scripts).toHaveLength(0);
  });

  test("a valid PUT repairs an invalid file on disk, validated against the on-disk sibling", async () => {
    const h = harness();
    writeFileSync(h.configPath, "version: [");
    const fixed = await h.send("PUT", "/api/config", { version: 1, roots: { privat: h.root }, self_label: "Fixed" });
    expect(fixed.status).toBe(200);
    expect(readFileSync(h.configPath, "utf8")).toContain("self_label: Fixed");
    const { etag } = RoutesResponseSchema.parse(await (await h.call("/api/routes")).json());
    writeFileSync(h.routesPath, "routes: [");
    const routes = await h.send("PUT", "/api/routes", { version: 1, routes: [{ id: "gamma", root_path: join(h.root, "gamma") }] }, { "if-match": etag });
    expect(routes.status).toBe(200);
    expect(readFileSync(h.routesPath, "utf8")).toContain("gamma");
    writeFileSync(h.routesPath, stringify({ version: 1, routes: [{ id: "alpha", root_path: h.alpha }] }));
    await expectError(await h.send("PUT", "/api/config", { version: 1, roots: { privat: join(h.root, "elsewhere") } }), 400, "VALIDATION_ERROR");
  });

  test("health reflects onboarding", async () => {
    const h = harness();
    expect(lstatSync(h.socket).isSocket()).toBe(true);
    expect(lstatSync(h.socket).mode & 0o777).toBe(0o600);
    expect(HealthResponseSchema.parse(await (await h.call("/api/health")).json()).onboardingCompleted).toBe(false);
    expect(await (await h.call("/api/onboarding/complete", { method: "POST" })).json()).toEqual({ ok: true });
    expect(HealthResponseSchema.parse(await (await h.call("/api/health")).json())).toMatchObject({ ok: true, onboardingCompleted: true });
  });

  test("routes PUT requires the current etag and emits routes.updated once", async () => {
    const h = harness();
    const initial = RoutesResponseSchema.parse(await (await h.call("/api/routes")).json());
    expect(initial.pathStatus).toEqual([{ routeId: "alpha", exists: true, confined: true, rawGitSafe: true, message: null }]);
    const next = { version: 1, routes: [...initial.routes, { id: "beta", root_path: join(h.root, "beta") }] };
    await expectError(await h.send("PUT", "/api/routes", next, { "if-match": "stale" }), 409, "CONFLICT");
    await expectError(await h.send("PUT", "/api/routes", next), 409, "CONFLICT");
    const saved = await h.send("PUT", "/api/routes", next, { "if-match": `"${initial.etag}"` });
    expect(saved.status).toBe(200);
    const body = RoutesResponseSchema.parse(await saved.json());
    expect(body.routes.map(({ id }) => id)).toEqual(["alpha", "beta"]);
    expect(body.etag).not.toBe(initial.etag);
    expect(h.seen).toEqual([{ type: "routes.updated", etag: body.etag }]);
    await expectError(await h.send("PUT", "/api/routes", next, { "if-match": initial.etag }), 409, "CONFLICT");
  });

  test("a root changed through PUT /api/routes moves its project, and a folder another project owns is refused", async () => {
    const h = harness();
    const registry = () => h.db.query<{ id: string; root: string }, []>("SELECT id, root FROM project_registry ORDER BY id").all();
    const initial = RoutesResponseSchema.parse(await (await h.call("/api/routes")).json());
    const moved = join(h.root, "alpha-moved");
    mkdirSync(moved);
    const saved = await h.send("PUT", "/api/routes", { version: 1, routes: [{ ...initial.routes[0], root_path: moved }] }, { "if-match": initial.etag });
    expect(saved.status).toBe(200);
    const body = RoutesResponseSchema.parse(await saved.json());
    expect(body.routes).toMatchObject([{ id: "alpha", root_path: moved }]);
    expect(registry()).toEqual([{ id: "alpha", root: realpathSync(moved) }]);
    await expectError(await h.send("PUT", "/api/routes", { version: 1, routes: [...body.routes, { id: "other", root_path: moved }] },
      { "if-match": body.etag }), 409, "CONFLICT");
    expect(registry()).toEqual([{ id: "alpha", root: realpathSync(moved) }]);
    const shared = join(h.root, "shared");
    mkdirSync(shared);
    await expectError(await h.send("PUT", "/api/routes", { version: 1, routes: [...body.routes, { id: "one", root_path: shared }, { id: "two", root_path: shared }] },
      { "if-match": body.etag }), 409, "CONFLICT");
    expect(readFileSync(h.routesPath, "utf8")).not.toContain("shared");

    // Dangling symlink is refused with 409 without writing routes.yaml.
    const dangling = join(h.root, "dangling");
    symlinkSync(join(h.root, "does-not-exist"), dangling);
    await expectError(await h.send("PUT", "/api/routes", { version: 1, routes: [...body.routes, { id: "bad", root_path: dangling }] },
      { "if-match": body.etag }), 409, "CONFLICT");
    expect(readFileSync(h.routesPath, "utf8")).not.toContain("dangling");

    // Non-cyclic chain move works regardless of order, while cyclic swap returns 409.
    const betaDir = join(h.root, "beta-dir");
    const gammaDir = join(h.root, "gamma-dir");
    mkdirSync(betaDir);
    mkdirSync(gammaDir);
    const added = RoutesResponseSchema.parse(await (await h.send("PUT", "/api/routes",
      { version: 1, routes: [...body.routes, { id: "beta", root_path: betaDir }] }, { "if-match": body.etag })).json());
    const chained = await h.send("PUT", "/api/routes", {
      version: 1,
      routes: [
        { ...added.routes[0], root_path: betaDir },
        { ...added.routes[1], root_path: gammaDir },
      ],
    }, { "if-match": added.etag });
    expect(chained.status).toBe(200);
    const chainedBody = RoutesResponseSchema.parse(await chained.json());
    expect(registry()).toEqual([
      { id: "alpha", root: realpathSync(betaDir) },
      { id: "beta", root: realpathSync(gammaDir) },
    ]);
    await expectError(await h.send("PUT", "/api/routes", {
      version: 1,
      routes: [
        { ...chainedBody.routes[0], root_path: gammaDir },
        { ...chainedBody.routes[1], root_path: betaDir },
      ],
    }, { "if-match": chainedBody.etag }), 409, "CONFLICT");
  });

  test("PUT /api/routes keeps routes.yaml and SQLite in sync on map failure, and maps RegistryConflictError from beforePublish to 409", async () => {
    const h = harness();
    const initial = RoutesResponseSchema.parse(await (await h.call("/api/routes")).json());
    const moved = join(h.root, "alpha-map-fail");
    mkdirSync(join(moved, ".todos"), { recursive: true });
    writeFileSync(join(moved, ".todos", "list.md"), "- [ ] task\n");

    // 4. Simulate a map-generation write failure during PUT /api/routes; SQLite and routes.yaml stay in sync and self-heal on refresh.
    h.db.exec(`CREATE TRIGGER fail_map_update BEFORE UPDATE OF file_map_json ON project_registry
      WHEN NEW.file_map_json IS NOT NULL BEGIN SELECT RAISE(ABORT, 'map failed'); END;`);
    const saved = await h.send("PUT", "/api/routes", {
      version: 1,
      routes: [{ ...initial.routes[0], root_path: moved }],
    }, { "if-match": initial.etag });
    expect(saved.status).toBe(200);
    const body = RoutesResponseSchema.parse(await saved.json());
    expect(body.routes).toMatchObject([{ id: "alpha", root_path: moved }]);
    expect(readFileSync(h.routesPath, "utf8")).toContain("alpha-map-fail");
    expect(h.db.query<{ root: string; file_map_json: string | null }, []>("SELECT root, file_map_json FROM project_registry WHERE id = 'alpha'").get())
      .toEqual({ root: realpathSync(moved), file_map_json: null });

    h.db.exec("DROP TRIGGER fail_map_update;");
    const healed = h.watcher.registry.list(true).find(({ id }) => id === "alpha");
    expect(healed?.fileMap).toContainEqual({ kind: "todos", path: ".todos/list.md" });

    // 8. RegistryConflictError thrown in beforePublish (applyRoutes) reaches the 409 CONFLICT handler.
    const originalCheck = h.watcher.registry.checkRoutes;
    h.watcher.registry.checkRoutes = () => null;
    try {
      await expectError(await h.send("PUT", "/api/routes", {
        version: 1,
        routes: [...body.routes, { id: "dup", root_path: moved }],
      }, { "if-match": body.etag }), 409, "CONFLICT");
    } finally {
      h.watcher.registry.checkRoutes = originalCheck;
    }
    expect(readFileSync(h.routesPath, "utf8")).not.toContain("dup");
  });

  test("invalid settings PUTs return 400 without writing or emitting", async () => {
    const h = harness();
    const config = readFileSync(h.configPath, "utf8");
    const routes = readFileSync(h.routesPath, "utf8");
    const { etag } = RoutesResponseSchema.parse(await (await h.call("/api/routes")).json());
    await expectError(await h.send("PUT", "/api/config", { version: 2 }), 400, "VALIDATION_ERROR");
    await expectError(await h.send("PUT", "/api/config", { version: 1, roots: { privat: join(h.root, "elsewhere") } }), 400, "VALIDATION_ERROR");
    await expectError(await h.call("/api/config", { method: "PUT", body: "{not json" }), 400, "VALIDATION_ERROR");
    await expectError(await h.send("PUT", "/api/routes", { version: 1, routes: [{ id: "thread", root_path: h.alpha }] },
      { "if-match": etag }), 400, "VALIDATION_ERROR");
    await expectError(await h.send("PUT", "/api/routes", { version: 1, routes: [{ id: "out", root_path: "/outside" }] },
      { "if-match": etag }), 400, "VALIDATION_ERROR");
    expect(readFileSync(h.configPath, "utf8")).toBe(config);
    expect(readFileSync(h.routesPath, "utf8")).toBe(routes);
    expect(h.seen).toEqual([]);
  });

  test("config PUT streams config.updated over SSE only when content changes", async () => {
    const h = harness();
    const response = await h.call("/api/events");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No SSE body");
    const decoder = new TextDecoder();
    let text = "";
    const next = { version: 1, roots: { privat: h.root }, self_label: "Tester" };
    const put = await h.send("PUT", "/api/config", next);
    expect(((await put.json()) as { config: { self_label: string } }).config.self_label).toBe("Tester");
    // The app's pa-self-label reads the owner's label from here.
    expect(((await (await h.call("/api/config")).json()) as { config: { self_label: string } }).config.self_label).toBe("Tester");
    while (!text.includes("config.updated")) text += decoder.decode((await reader.read()).value);
    expect(text).toContain(`data: ${JSON.stringify({ type: "config.updated" })}\n\n`);
    expect(readFileSync(h.configPath, "utf8")).toContain("self_label: Tester");
    await h.send("PUT", "/api/config", next);
    expect(h.seen).toEqual([{ type: "config.updated" }]);
    await reader.cancel();
  });

  test("secrets status uses the PA_TEST_MODE fallbacks and needs URL plus secret for t3_webhook", async () => {
    const h = harness();
    expect(await (await h.call("/api/secrets/status")).json()).toEqual({ soniox: true, elevenlabs: false, t3_webhook: false, vault_available: false });
  });

  test("inbox, history and meeting detail read resting state", async () => {
    const h = harness();
    const note = join(h.alpha, ".meetings", "openwhispr-2.md");
    mkdirSync(join(h.alpha, ".meetings"));
    writeFileSync(note, "# Planning notes\n");
    const insert = h.db.query(`INSERT INTO note_sync_state (note_id, title, status, transcript_sha256, last_seen_change_at,
      routed_project_id, note_output_path, attempts, last_error, updated_at) VALUES (?, ?, ?, 'sha', 1, ?, ?, ?, ?, ?)`);
    insert.run(1, "Old", "preexisting", null, null, 0, null, 1);
    insert.run(2, "Planning", "done", "alpha", note, 0, null, 3);
    insert.run(3, "Broken", "failed", null, null, 3, "apply_failed", 2);
    insert.run(4, "Escape", "done", "alpha", "/etc/hosts", 0, null, 4);
    h.db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
      VALUES ('t1', 1, ?, 'Summary', 'planning', '["alpha","unknown"]', 'Uncertain', 'pending', 5)`, [join(h.stateDir, "inbox", "t1.md")]);

    const inbox = InboxResponseSchema.parse(await (await h.call("/api/inbox")).json());
    expect(inbox.triage).toEqual([{ id: "t1", noteId: 1, summary: "Summary", suggestedNewFolderSlug: "planning",
      candidateProjectIds: ["alpha", "unknown"], reason: "Uncertain", status: "pending", createdAt: 5,
      kind: "choose_project", title: "Old", confidence: 0, candidates: [{ id: "alpha", name: "alpha" }], filedProjectId: null }]);
    expect(inbox.failedMeetings.map(({ noteId }) => noteId)).toEqual([3]);

    const history = HistoryResponseSchema.parse(await (await h.call("/api/history")).json());
    expect(history).toMatchObject({ dictations: [] });
    expect(history.meetings.map(({ noteId }) => noteId)).toEqual([4, 2, 3]);
    expect(history.meetings.map(({ waiting }) => waiting)).toEqual([null, null, null]);
    await h.settings.patchConfig((raw) => ({ ...raw, openwhispr: { ...(raw.openwhispr as object), enabled: false } }));
    const paused = HistoryResponseSchema.parse(await (await h.call("/api/history")).json());
    expect(paused.meetings.map(({ waiting }) => waiting?.reason ?? null)).toEqual([null, null, "paused"]);
    await h.settings.patchConfig((raw) => ({ ...raw, openwhispr: { ...(raw.openwhispr as object), enabled: true } }));
    const filtered = HistoryResponseSchema.parse(await (await h.call("/api/history?q=plan&limit=5")).json());
    expect(filtered.meetings.map(({ noteId }) => noteId)).toEqual([2]);
    expect((await (await h.call("/api/history?type=dictation")).json())).toEqual({ dictations: [], meetings: [] });
    await expectError(await h.call("/api/history?limit=0"), 400, "VALIDATION_ERROR");

    const detail = MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/2")).json());
    expect(detail.noteMarkdown).toBe("# Planning notes\n");
    expect(detail.meeting).toMatchObject({ projectName: "alpha", projectRoot: h.alpha });
    expect(detail.waiting).toBeNull();
    expect(MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/4")).json()).noteMarkdown).toBeNull();
    await expectError(await h.call("/api/meetings/99"), 404, "NOT_FOUND");
  });

  test("a project that left the catalog keeps its own name and root, even when its route ID was reused", async () => {
    const h = harness();
    const gone = join(h.root, "privat", "gone_project");
    mkdirSync(join(gone, ".meetings"), { recursive: true });
    const note = join(gone, ".meetings", "openwhispr-5.md");
    writeFileSync(note, "# Discovered\n");
    h.db.run(`INSERT INTO note_sync_state (note_id, title, status, transcript_sha256, last_seen_change_at, routed_project_id,
      routed_root, note_output_path, attempts, updated_at) VALUES (5, 'Gone', 'done', 'sha', 1, 'alpha', ?, ?, 0, 1)`, [gone, note]);
    const detail = MeetingDetailResponseSchema.parse(await (await h.call("/api/meetings/5")).json());
    expect(detail.meeting).toMatchObject({ projectName: "gone_project", projectRoot: gone, noteOutputPath: note });
    expect(detail.noteMarkdown).toBe("# Discovered\n");
  });

  test("a meeting retry says when filing is off, so the app can explain why nothing happened", async () => {
    const h = harness();
    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, last_error, updated_at)
      VALUES (8, 'failed', 'sha', 1, 'unavailable', 1)`);
    expect(await (await h.call("/api/meetings/8/retry", { method: "POST" })).json()).toEqual({ status: "failed", filingOff: false });
    await h.settings.patchConfig((raw) => ({ ...raw, openwhispr: { ...(raw.openwhispr as object), enabled: false } }));
    expect(await (await h.call("/api/meetings/8/retry", { method: "POST" })).json()).toEqual({ status: "failed", filingOff: true });
  });

  test("meetings and triage routes validate input and map unknown ids to 404", async () => {
    const h = harness();
    expect(await (await h.send("POST", "/api/meetings/sync", {})).json()).toEqual({ scanned: 0, processed: [], triage: [], skipped: [] });
    await expectError(await h.send("POST", "/api/meetings/sync", { noteId: -1 }), 400, "VALIDATION_ERROR");
    await expectError(await h.call("/api/meetings/7/retry", { method: "POST" }), 404, "NOT_FOUND");
    await expectError(await h.send("POST", "/api/triage/missing/apply", { action: "dismiss" }), 404, "NOT_FOUND");

    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, updated_at)
      VALUES (1, 'needs_triage', 'sha', 1, 1)`);
    const staged = join(h.stateDir, "inbox", "t1.md");
    writeFileSync(staged, "staged");
    h.db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
      VALUES ('t1', 1, ?, 'S', 'slug', '[]', 'R', 'pending', 1)`, [staged]);
    await expectError(await h.send("POST", "/api/triage/t1/apply", { action: "explode" }), 400, "VALIDATION_ERROR");
    expect(await (await h.send("POST", "/api/triage/t1/apply", { action: "dismiss" })).json()).toEqual({ status: "preexisting" });
    expect(existsSync(staged)).toBe(false);
    expect(h.seen).toContainEqual({ type: "inbox.updated", pendingCount: 0 });
  });

  test("a manually added meeting to-do is logged and included in actions alongside mapped files", async () => {
    let addedId = "";
    let calls = 0;
    let providerPrompt = "";
    const complete: Complete = async (task, prompt, schema, deadline, feature, signal) => {
      expect([task, deadline, feature]).toEqual(["meeting_actions", Infinity, "meetings"]);
      expect(signal).toBeInstanceOf(AbortSignal);
      calls++;
      providerPrompt = prompt;
      return { data: schema.parse({ chunks: [{
        category: "codebase", subcategory: "documentation", timing: "now", timingDetail: null,
        title: "Update the release checklist", summary: "Document the release checks.",
        todoIds: [addedId, "task-second"], todoTexts: [], prompt: "Update the checklist in docs/operations.md.", canExecuteDirectly: true,
      }] }), providerId: "anthropic", model: "fixture" };
    };
    const h = harness(undefined, complete);
    for (const dir of [".todos", ".meetings", "docs"]) mkdirSync(join(h.alpha, dir));
    mkdirSync(join(h.alpha, ".personal-assistant"), { recursive: true });
    writeFileSync(join(h.alpha, PA_CONFIG_FILE), stringify({ id: "alpha", map: {
      todo_target: ".todos/release.md", todos: [".todos/secondary.md"],
    } }));
    const todoFile = join(h.alpha, ".todos", "release.md");
    const summary = join(h.alpha, ".meetings", "openwhispr-42.md");
    writeFileSync(todoFile, "- [x] Already checked <!-- pa id=done-item n=42 -->\n- [ ] Other meeting <!-- pa id=other-item n=43 -->\n");
    writeFileSync(join(h.alpha, ".todos", "secondary.md"), "- [ ] List expected checks <!-- pa id=task-second n=42 -->\n");
    writeFileSync(summary, "# Checklist planning\n\nAgree which checks run on release.\n");
    writeFileSync(join(h.alpha, "docs", "operations.md"), "# Release checklist\n\nThe test host is test.example.test.\n");
    h.db.run(`INSERT INTO note_sync_state (note_id, title, note_created_at, status, transcript_sha256, last_seen_change_at,
      routed_project_id, note_output_path, updated_at) VALUES (42, 'Release planning', '2026-12-01 10:00:00', 'done', 'sha', 1, 'alpha', ?, 1)`, [summary]);

    const readProject = async () => TodosResponseSchema.parse(await (await h.call("/api/todos")).json()).projects[0]!;
    const { revision } = await readProject();
    const session = "meeting-edit-session";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const add = (noteId: number) => h.send("POST", "/api/todos/items", {
      root: h.alpha, revision, session, edit: { type: "add", text: "Document the release checks", noteId },
    });
    await expectError(await add(0), 400, "VALIDATION_ERROR");
    const created = await add(42);
    expect(created.status).toBe(200);
    const added = (await readProject()).items.find((item) => item.text === "Document the release checks");
    expect(await created.json()).toEqual({ ok: true, itemId: added!.id, file: ".todos/release.md" });
    expect(added).toMatchObject({ done: false, source: { noteId: 42, title: "Release planning", createdAt: "2026-12-01T10:00:00Z" } });
    addedId = added!.id;
    expect(readFileSync(todoFile, "utf8")).toContain(`- [ ] Document the release checks <!-- pa id=${addedId} n=42 -->`);
    expect(readProjectLog(h.alpha, [h.root]).map(({ event }) => event)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "stored", source: expect.objectContaining({ kind: "app", session }), items: [
        { kind: "todo.add", id: addedId, file: ".todos/release.md", text: "Document the release checks", noteId: 42 },
      ] }),
      expect.objectContaining({ type: "applied", itemId: addedId, source: expect.objectContaining({ kind: "app" }) }),
    ]));

    const path = "/api/meetings/42/actions";
    const response = await h.call(path, { method: "POST" });
    expect(response.status).toBe(200);
    const result = MeetingActionsResponseSchema.parse(await response.json());
    expect(result).toMatchObject({ noteId: 42, projectId: "alpha", projectName: "alpha", projectRoot: h.alpha,
      docsUsed: ["docs/operations.md"], chunks: [{ todoIds: [addedId, "task-second"], todoTexts: ["Document the release checks", "List expected checks"] }],
    });
    expect(result.chunks[0]?.prompt).toContain(`pa:id=${addedId} in ".todos/release.md"`);
    expect(result.chunks[0]?.prompt).toContain('pa:id=task-second in ".todos/secondary.md"');
    expect(providerPrompt).toContain("test.example.test");
    expect(providerPrompt).toContain("Checklist planning");
    expect(providerPrompt).not.toContain("Other meeting");
    expect(providerPrompt).not.toContain("done-item");
    expect(await (await h.send("POST", path, {})).json()).toEqual(result);
    expect(calls).toBe(1);
    expect((await h.send("POST", path, { refresh: true })).status).toBe(200);
    expect(calls).toBe(2);
  });

  test("meeting reads reject a filing root replaced by a symlink to another allowed project", async () => {
    let calls = 0;
    const h = harness(undefined, async () => {
      calls++;
      throw new ProviderError("cli_missing");
    });
    const other = join(h.root, "neighbor");
    mkdirSync(join(h.alpha, ".meetings"));
    mkdirSync(join(other, ".meetings"), { recursive: true });
    const file = ".meetings/openwhispr-42.md";
    writeFileSync(join(h.alpha, file), "# Filed notes");
    writeFileSync(join(other, file), "# Neighbor notes");
    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at,
      routed_project_id, routed_root, note_output_path, updated_at) VALUES
      (42, 'done', 'sha', 1, 'alpha', ?, ?, 1), (43, 'done', 'sha', 1, 'alpha', NULL, ?, 1)`,
      [h.alpha, join(h.alpha, file), join(h.alpha, file)]);
    const detail = async (id: number) => MeetingDetailResponseSchema.parse(await (await h.call(`/api/meetings/${id}`)).json());
    expect((await detail(42)).noteMarkdown).toBe("# Filed notes");
    expect((await detail(43)).noteMarkdown).toBe("# Filed notes");
    renameSync(h.alpha, join(h.root, "former-alpha"));
    symlinkSync(other, h.alpha);
    for (const id of [42, 43]) {
      expect((await detail(id)).noteMarkdown).toBeNull();
      await expectError(await h.send("POST", `/api/meetings/${id}/actions`, {}), 404, "NOT_FOUND");
    }
    expect(calls).toBe(0);
  });

  test("actions use the mapped summary and exclude indexed completed and deleted to-dos", async () => {
    let calls = 0;
    const h = harness(undefined, async (_task, body, schema) => {
      calls++;
      expect(body).toContain("Schedule the remaining check");
      expect(body.split("## Summary")[0]).toContain("Already verified");
      expect(body.split("## Summary")[0]).toContain("Update the release notes");
      expect(body.split("## Summary")[0]).toContain("Update the changelog");
      expect(body.split("## Summary")[0]).toContain("Removed stamped task");
      return { data: schema.parse({ chunks: [] }), providerId: "anthropic", model: "fixture" };
    });
    mkdirSync(join(h.alpha, ".personal-assistant"));
    mkdirSync(join(h.alpha, "notes"));
    writeFileSync(join(h.alpha, PA_CONFIG_FILE), stringify({ id: "alpha", map: { meetings: "notes" } }));
    writeFileSync(join(h.alpha, "notes", "openwhispr-42.md"), "Schedule the remaining check.");
    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at,
      routed_project_id, routed_root, updated_at) VALUES (42, 'done', 'sha', 1, 'alpha', ?, 1)`, [h.alpha]);
    const ts = "2026-12-01T10:00:00Z";
    const file = ".todos/README.md";
    const meeting = { kind: "meeting" as const, noteId: 42, occurredAt: ts };
    const app = { kind: "app" as const, session: "fixture-session", occurredAt: ts };
    indexLogEvents(h.db, "alpha", [
      { v: 1, type: "stored", eventId: "meeting-stored", ts, source: meeting, items: [
        { kind: "todo.add", id: "finished", file, text: "Already verified" },
        { kind: "todo.add", id: "removed", file, text: "Update the release notes" },
      ] },
      { v: 1, type: "stored", eventId: "app-stored", ts, source: app, items: [
        { kind: "todo.add", id: "removed-stamped", file, text: "Removed stamped task", noteId: 42 },
      ] },
      { v: 1, type: "applied", eventId: "finish", ts, source: meeting, kind: "todo.done", itemId: "finished", file },
      { v: 1, type: "applied", eventId: "rename", ts, source: app, kind: "todo.set", itemId: "removed", file, text: "Update the changelog" },
      { v: 1, type: "applied", eventId: "remove", ts, source: app, kind: "todo.delete", itemId: "removed", file },
      { v: 1, type: "applied", eventId: "remove-stamped", ts, source: app, kind: "todo.delete", itemId: "removed-stamped", file },
    ]);

    const response = await h.send("POST", "/api/meetings/42/actions", {});
    expect(response.status).toBe(200);
    expect(MeetingActionsResponseSchema.parse(await response.json()).chunks).toEqual([]);
    expect(calls).toBe(1);
  });

  test("actions suppress completion targets for cross-file duplicate PA IDs and uncataloged projects", async () => {
    const prompts: string[] = [];
    const h = harness(undefined, async (_task, body, schema) => {
      prompts.push(body);
      const refs = [...body.matchAll(/"ref":"([^"]+)"/g)].map((m) => m[1]!);
      return {
        data: schema.parse({
          chunks: [{
            category: "codebase",
            subcategory: null,
            timing: "now",
            timingDetail: null,
            title: "Run checks",
            summary: "Verify items.",
            todoIds: refs,
            todoTexts: [],
            prompt: "Run checks.",
            canExecuteDirectly: true,
          }],
        }),
        providerId: "anthropic",
        model: "fixture",
      };
    });
    mkdirSync(join(h.alpha, ".personal-assistant"));
    mkdirSync(join(h.alpha, ".todos"));
    writeFileSync(join(h.alpha, PA_CONFIG_FILE), stringify({ id: "alpha", map: { todo_target: ".todos/README.md", todos: [".todos/README.md", "secondary.md"] } }));
    writeFileSync(join(h.alpha, ".todos", "README.md"), [
      "- [ ] First copy <!-- pa id=repeat n=42 -->",
      "- [ ] Second copy <!-- pa id=repeat n=42 -->",
    ].join("\n"));
    writeFileSync(join(h.alpha, "secondary.md"), "- [ ] Third copy <!-- pa id=repeat n=42 -->\n");
    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at,
      routed_project_id, routed_root, updated_at) VALUES (42, 'done', 'sha', 1, 'alpha', ?, 1)`, [h.alpha]);
    const dupRes = MeetingActionsResponseSchema.parse(await (await h.send("POST", "/api/meetings/42/actions", {})).json());
    expect(dupRes.chunks[0]?.todoIds).toEqual([]);
    expect(dupRes.chunks[0]?.prompt).not.toContain("pa:id=repeat");

    const orphan = join(h.root, "orphan");
    mkdirSync(join(orphan, ".todos"), { recursive: true });
    writeFileSync(join(orphan, ".todos", "README.md"), "- [ ] Orphan item <!-- pa id=orphan1 n=43 -->\n");
    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at,
      routed_project_id, routed_root, updated_at) VALUES (43, 'done', 'sha', 1, 'orphan', ?, 1)`, [orphan]);
    const orphanRes = MeetingActionsResponseSchema.parse(await (await h.send("POST", "/api/meetings/43/actions", {})).json());
    expect(orphanRes.chunks[0]?.todoIds).toEqual([]);
    expect(orphanRes.chunks[0]?.todoTexts).toEqual(["Orphan item"]);
    expect(orphanRes.chunks[0]?.prompt).not.toContain("pa:id=orphan1");
    expect(prompts.length).toBe(2);
  });

  test("meeting actions validates requests and returns 404 for unfiled meetings and 503 without a provider", async () => {
    let calls = 0;
    const h = harness(undefined, async () => {
      calls++;
      throw new ProviderError("cli_missing");
    });
    const summary = join(h.alpha, ".meetings", "openwhispr-12.md");
    mkdirSync(join(h.alpha, ".meetings"));
    writeFileSync(summary, "- Review the rollout checklist\n");
    h.db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at,
      routed_project_id, note_output_path, updated_at) VALUES (11, 'active', 'sha', 1, 'alpha', NULL, 1), (12, 'done', 'sha', 1, 'alpha', ?, 1)`, [summary]);
    const actions = (id: number, body: unknown = {}) => h.send("POST", `/api/meetings/${id}/actions`, body);
    await expectError(await actions(0), 404, "NOT_FOUND");
    await expectError(await actions(99), 404, "NOT_FOUND");
    await expectError(await actions(11), 404, "NOT_FOUND");
    await expectError(await actions(12, { refresh: "yes" }), 400, "VALIDATION_ERROR");
    await expectError(await actions(12, { extra: true }), 400, "VALIDATION_ERROR");
    expect(calls).toBe(0);
    await expectError(await actions(12), 503, "UNAVAILABLE");
    expect(calls).toBe(1);
  });

  test("meetings projects exposes both sources and dry run validates the limit", async () => {
    const h = harness();
    const t3 = join(h.stateDir, "t3.db");
    using source = new Database(t3);
    source.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)");
    const project = join(h.alpha, "..", "synthetic");
    mkdirSync(project);
    source.run("INSERT INTO projection_projects VALUES ('fixture', ?, NULL, NULL)", [project]);
    await h.settings.patchConfig((config) => ({ ...config, threads: { t3_state_db: t3 } }));
    expect(await (await h.call("/api/meetings/projects")).json()).toEqual({ projects: [
      { id: "alpha", name: "alpha", source: "config" }, { id: "synthetic", name: "synthetic", source: "discovered" },
    ] });
    const explicit = await (await h.call("/api/routes")).json();
    expect(explicit).toMatchObject({ routes: [{ id: "alpha" }] });
    await expectError(await h.send("POST", "/api/meetings/dry-run", { limit: 0 }), 400, "VALIDATION_ERROR");
    await expectError(await h.send("POST", "/api/meetings/dry-run", { limit: 2 }), 503, "UNAVAILABLE");
  });

  test("providers list health and reset clears cooldown", async () => {
    const h = harness();
    h.db.run(`INSERT INTO provider_health (provider_id, cooldown_until, consecutive_failures, last_error_kind, updated_at)
      VALUES ('anthropic', 99999999999999, 2, 'quota', 1)`);
    const before = ProvidersResponseSchema.parse(await (await h.call("/api/providers")).json());
    expect(before.untrusted).toEqual(["anthropic"]);
    expect(before.health[0]).toMatchObject({ providerId: "anthropic", consecutiveFailures: 2, lastErrorKind: "quota" });
    expect(await (await h.call("/api/providers/anthropic/reset", { method: "POST" })).json()).toEqual({ ok: true });
    const after = ProvidersResponseSchema.parse(await (await h.call("/api/providers")).json());
    expect(after.health[0]).toMatchObject({ cooldownUntil: null, consecutiveFailures: 0, lastErrorKind: null });
    expect(h.seen).toEqual([{ type: "provider.health", providerId: "anthropic", cooldownUntil: null, errorKind: null }]);
    await expectError(await h.call("/api/providers/ollama/reset", { method: "POST" }), 404, "NOT_FOUND");
  });

  test("doctor runs offline checks and out-of-slice routes are 404", async () => {
    const h = harness();
    const doctor = DoctorResponseSchema.parse(await (await h.call("/api/doctor")).json());
    expect(doctor.checks.find(({ id }) => id === "state_db")?.ok).toBe(true);
    expect(doctor.checks.find(({ id }) => id === "provider:anthropic")?.ok).toBe(false);
    for (const path of ["/api/downloads/scan", "/api/dictation/sessions", "/api/talkback/speak", "/api/system/install-cli"]) {
      await expectError(await h.call(path, { method: "POST" }), 404, "NOT_FOUND");
    }
  });

  test("voice dispatch launches via a one-shot consume entry", async () => {
    const h = harness();
    const result = await (await h.send("POST", "/api/voice/dispatch", { text: "computer: open notes" })).json();
    expect(result).toEqual({ route: null, status: "launched", message: "Opening Terminal for computer use" });
    const id = / ([0-9a-f-]{36})$/.exec(h.scripts[0]?.at(-1) ?? "")?.[1];
    const consumed = await (await h.call(`/api/voice/launch/${id}/consume`, { method: "POST" })).json();
    expect(consumed).toEqual({ argv: ["/usr/local/bin/claude", "--model", "claude-opus-5-5", "--", "open notes"], cwd: realpathSync(h.root) });
    await expectError(await h.call(`/api/voice/launch/${id}/consume`, { method: "POST" }), 404, "NOT_FOUND");
    await expectError(await h.send("POST", "/api/voice/dispatch", { text: "" }), 400, "VALIDATION_ERROR");
  });
});

test("oversized stdin frames are dropped through their newline, counted in bytes", async () => {
  const store = createSecretsStore({});
  const encoder = new TextEncoder();
  const frame = (key: string) => JSON.stringify({ type: "secrets", secrets: { soniox_api_key: key }, vault_available: true });
  const chunks = [
    encoder.encode("z".repeat(40_000)),
    encoder.encode(`${"z".repeat(40_000)}${frame("suffix")}\n`),
    encoder.encode(`${frame("é".repeat(40_000))}\n${frame("ok")}`),
  ];
  let invalid = 0;
  await store.readFrames(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), () => invalid++);
  expect(invalid).toBe(2);
  expect(store.get()).toEqual({ soniox_api_key: "ok" });
  expect(store.status().vault_available).toBe(true);
});

describe("pa-backend startup", () => {
  const entry = join(import.meta.dir, "../src/main.ts");

  function spawnBackend(root: string, extra: Record<string, string> = {}) {
    const env = { PATH: process.env.PATH ?? "", HOME: root, PA_CONFIG_DIR: join(root, "config"), PA_STATE_DIR: join(root, "state"), ...extra };
    const child = Bun.spawn([process.execPath, entry], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    });
    return child;
  }

  async function handshake(child: ReturnType<typeof spawnBackend>) {
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    return JSON.parse(new TextDecoder().decode(value).split("\n")[0] ?? "") as { socket: string; pid: number };
  }

  test.skipIf(process.platform !== "darwin")("supervised backend binds 0600 pa.sock, takes stdin secrets, and exits on EOF", async () => {
    const root = temp();
    const env = {
      PA_SUPERVISED: "1", PA_TEST_MODE: "1", PA_TEST_T3_WEBHOOK_URL: "https://t3.example.test/hook", PA_TEST_T3_WEBHOOK_SECRET: "s",
    };
    const first = spawnBackend(root, env);
    const ready = await handshake(first);
    expect(ready).toEqual({ socket: join(root, "state", "pa.sock"), pid: first.pid });
    expect(lstatSync(ready.socket).mode & 0o777).toBe(0o600);
    const status = async () => (await fetch("http://localhost/api/secrets/status", { unix: ready.socket })).json();
    expect(await status()).toEqual({ soniox: false, elevenlabs: false, t3_webhook: true, vault_available: false });

    first.stdin.write(`${JSON.stringify({ type: "secrets", secrets: { soniox_api_key: "k" }, vault_available: true })}\n`);
    first.stdin.flush();
    for (let i = 0; i < 50 && !((await status()) as { soniox: boolean }).soniox; i++) await Bun.sleep(20);
    expect(await status()).toEqual({ soniox: true, elevenlabs: false, t3_webhook: false, vault_available: true });

    const supervised = spawnBackend(root, env);
    expect(await supervised.exited).toBe(2);
    expect(JSON.parse(await new Response(supervised.stderr).text())).toEqual({ error: "already_running", pid: first.pid });
    const unsupervised = spawnBackend(root);
    expect(await unsupervised.exited).toBe(0);

    const started = performance.now();
    first.stdin.end();
    expect(await first.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(existsSync(ready.socket)).toBe(false);
  }, 15000);

  test.skipIf(process.platform !== "darwin")("chat wishes startup discovers named projects through the T3 projection", async () => {
    const root = temp();
    const config = join(root, "config");
    const project = join(root, "project");
    const t3Path = join(root, "t3.sqlite");
    mkdirSync(config);
    mkdirSync(join(project, WISHES_DIR), { recursive: true });
    writeFileSync(join(project, WISHES_DIR, WISHES_FILE), "# Chat wishes\n\n- ⬜ fixture\n");
    writeFileSync(join(config, "config.yaml"), stringify({
      version: 1, roots: { privat: root }, openwhispr: { enabled: false },
      threads: { t3_state_db: t3Path, t3_cli: join(root, "no-t3-cli") },
    }));
    const child = spawnBackend(root);
    const { socket } = await handshake(child);
    const getWishes = async () => (await fetch("http://localhost/api/chat-wishes", { unix: socket })).json();
    expect(await getWishes()).toMatchObject({ discoveryError: "t3_discovery", projects: [] });
    const t3 = new Database(t3Path);
    try {
      t3.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, title TEXT, deleted_at TEXT, archived_at TEXT)");
      t3.run("INSERT INTO projection_projects VALUES ('fixture', ?, 'Fixture project', NULL, NULL)", [project]);
    } finally {
      t3.close();
    }
    expect(await getWishes()).toMatchObject({
      discoveryError: null, projects: [{ projectId: "fixture", name: "Fixture project", root: realpathSync(project), list: { state: "ready", counts: { open: 1 } } }],
    });
  }, 15000);

  test.skipIf(process.platform !== "darwin")("stdin EOF exits within 1s while a routes git probe hangs", async () => {
    const root = temp();
    const bin = join(root, "bin");
    const alpha = join(root, "alpha");
    for (const dir of [bin, join(root, "config"), join(alpha, ".git")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
    writeFileSync(join(root, "config", "config.yaml"), stringify({ version: 1, roots: { privat: root }, openwhispr: { db_path: join(root, "no-openwhispr.db") } }));
    writeFileSync(join(root, "config", "routes.yaml"), stringify({ version: 1, routes: [{ id: "alpha", root_path: alpha }] }));
    const child = spawnBackend(root, { PA_SUPERVISED: "1", PATH: `${bin}:${process.env.PATH ?? ""}` });
    const { socket } = await handshake(child);
    const pending = fetch("http://localhost/api/routes", { unix: socket }).catch(() => undefined);
    await Bun.sleep(200);
    expect((await fetch("http://localhost/api/health", { unix: socket, signal: AbortSignal.timeout(500) })).ok).toBe(true);
    const started = performance.now();
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(1500);
    await pending;
  }, 15000);

  test.skipIf(process.platform !== "darwin")("a stale socket is replaced and an overlong socket path is refused", async () => {
    const root = temp();
    const first = spawnBackend(root);
    const { socket } = await handshake(first);
    first.kill("SIGKILL");
    await first.exited;
    expect(lstatSync(socket).isSocket()).toBe(true);
    const second = spawnBackend(root);
    await handshake(second);
    expect((await fetch("http://localhost/api/health", { unix: socket })).ok).toBe(true);
    second.kill("SIGTERM");
    expect(await second.exited).toBe(0);

    const long = spawnBackend(root, { PA_STATE_DIR: join(root, "x".repeat(110)) });
    expect(await long.exited).toBe(78);
    expect(await new Response(long.stderr).text()).toContain("socket_path_too_long");
  }, 15000);

  test("--version exits 0 before any lock or socket work, and an invalid config exits 78", async () => {
    const root = temp();
    const version = Bun.spawn([process.execPath, entry, "--version"], { env: { PATH: process.env.PATH ?? "", HOME: root, PA_STATE_DIR: join(root, "state") }, stdout: "pipe" });
    expect(await version.exited).toBe(0);
    expect((await new Response(version.stdout).text()).trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(existsSync(join(root, "state"))).toBe(false);
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "config.yaml"), "version: 1\nunknown_key: true\n");
    const invalid = spawnBackend(root, { PA_SUPERVISED: "1" });
    expect(await invalid.exited).toBe(78);
    expect(await new Response(invalid.stderr).text()).toContain("config_invalid");
  }, 15000);
});

describe("whole-file sheet writes", () => {
  test("todos file write is revision-guarded, keeps CRLF and logs item changes", async () => {
    const h = harness();
    mkdirSync(join(h.alpha, ".todos"));
    const file = join(h.alpha, ".todos", "README.md");
    writeFileSync(file, "- [ ] Ship it <!-- pa id=ship0001 -->\r\n- [ ] Old task\r\n");
    const list = async () => (await (await h.call("/api/todos")).json()) as { projects: { root: string; revision: string }[] };
    const { root, revision } = (await list()).projects[0]!;
    const session = "sheet-session-1";
    const text = "- [x] Ship it <!-- pa id=ship0001 -->\n- [ ] New task\n";
    const send = (body: object) => h.send("POST", "/api/todos/file", { root, session, revision, text, ...body });
    expect([(await send({})).status, readFileSync(file, "utf8")]).toEqual([409, "- [ ] Ship it <!-- pa id=ship0001 -->\r\n- [ ] Old task\r\n"]);
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    expect((await send({ root: "/elsewhere" })).status).toBe(404);
    const unknown = await send({ file: ".todos/other.md" });
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: "unknown_file" }]);
    const minted = await send({ text: `${text}- [ ] Sneaky <!-- pa id=abcd9999 -->\n` });
    expect([minted.status, await minted.json()]).toEqual([422, { error: "unsupported", reason: "new_marker" }]);
    const fence = await send({ text: `${text}\`\`\`\nopen fence\n` });
    expect([fence.status, await fence.json()]).toEqual([422, { error: "unsupported", reason: "unparseable" }]);
    const stale = await send({ revision: "0".repeat(16) });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "stale" }]);
    expect(readFileSync(file, "utf8")).toBe("- [ ] Ship it <!-- pa id=ship0001 -->\r\n- [ ] Old task\r\n");
    expect(h.changed).toEqual([]);

    const ok = await send({});
    expect(ok.status).toBe(200);
    const written = readFileSync(file, "utf8");
    const newId = /New task <!-- pa id=([0-9a-f]{8}) -->/.exec(written)?.[1];
    expect(newId).toBeTruthy();
    expect(written).toBe(`- [x] Ship it <!-- pa id=ship0001 -->\r\n- [ ] New task <!-- pa id=${newId} -->\r\n`);
    const next = (await list()).projects[0]!.revision;
    expect(await ok.json()).toEqual({ revision: next, text: written });
    const again = await send({ revision: next, text: written });
    expect([again.status, await again.json()]).toEqual([200, { revision: next }]);
    expect(h.changed).toEqual([["todos"]]);

    const events = readProjectLog(h.alpha, [h.root]).map(({ event }) => event);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "stored", source: expect.objectContaining({ kind: "app", session }), items: [
        { id: "ship0001", kind: "todo.set", file: ".todos/README.md", text: "Ship it", done: true, status: "done" },
        { id: newId, kind: "todo.set", file: ".todos/README.md", text: "New task" },
      ] }),
      expect.objectContaining({ type: "applied", itemId: "ship0001", kind: "todo.set", status: "done" }),
    ]));
    expect(await (await h.send("POST", "/api/todos/edit/end", { session })).json()).toEqual({ ok: true });
    expect((await send({ revision: next })).status).toBe(409);
  });

  test("wishes file write over HTTP creates the list, refuses an open fence and needs the lease", async () => {
    const h = harness({ complete: async () => { throw new Error("no merge"); }, discoveryFails: () => false });
    const root = realpathSync(h.alpha);
    const session = "sheet-wishes-1";
    const text = "# Chat wishes\n\n## Wishes\n\n- ⬜ first\n";
    const send = (body: object) => h.send("POST", "/api/chat-wishes/file", { root, session, revision: null, text, ...body });
    expect([(await send({})).status, existsSync(join(h.alpha, WISHES_DIR, WISHES_FILE))]).toEqual([409, false]);
    expect((await send({ root: join(h.root, "nowhere") })).status).toBe(404);
    expect((await h.send("POST", "/api/chat-wishes/edit/begin", { root, session })).status).toBe(200);
    const fence = await send({ text: `${text}\n\`\`\`\nopen\n` });
    expect([fence.status, await fence.json()]).toEqual([422, { error: "unsupported", reason: "unparseable" }]);
    expect(h.changed).toEqual([]);
    const created = await send({});
    expect(created.status).toBe(200);
    const { revision, text: stamped } = (await created.json()) as { revision: string; text: string };
    expect(stamped).toMatch(/^# Chat wishes\n\n## Wishes\n\n- ⬜ first <!-- pa id=[0-9a-f]{8} -->\n$/);
    expect((await send({ revision, text: stamped })).status).toBe(200);
    expect(readFileSync(join(h.alpha, WISHES_DIR, WISHES_FILE), "utf8")).toBe(stamped);
    const listed = (await (await h.call("/api/chat-wishes")).json()) as { projects: { root: string; list: { revision: string } }[] };
    expect(listed.projects.find((project) => project.root === root)?.list.revision).toBe(revision);
    const stale = await send({ text: `${text}- ⬜ second\n` });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "stale" }]);
    expect(h.changed).toEqual([["wishes", "todos"]]);
  });

  test("Undo of a delete puts back only the deleted run with its marker, once, and never a marker that was not deleted", async () => {
    const h = harness({ complete: async () => { throw new Error("no merge"); }, discoveryFails: () => false });
    const root = realpathSync(h.alpha);
    mkdirSync(join(h.alpha, ".todos"));
    const file = join(h.alpha, ".todos", "README.md");
    writeFileSync(file, "- [ ] Keep <!-- pa id=keep0001 -->\n- [ ] Gone <!-- pa id=gone0001 -->\n  - Note: sub\n- [ ] Next <!-- pa id=next0001 -->\n");
    const revision = async () => ((await (await h.call("/api/todos")).json()) as { projects: { revision: string }[] }).projects[0]!.revision;
    const session = "restore-todos-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const gone = await h.send("POST", "/api/todos/items", { root, session, revision: await revision(), edit: { type: "delete", line: 2, current: "Gone" } });
    expect([gone.status, await gone.json()]).toEqual([200, { ok: true }]);
    expect(readFileSync(file, "utf8")).toBe("- [ ] Keep <!-- pa id=keep0001 -->\n- [ ] Next <!-- pa id=next0001 -->\n");
    const restore = async (run: string[], at = 1) =>
      h.send("POST", "/api/todos/file", { root, session, revision: await revision(), text: { action: "restore", at, run } });
    const forged = await restore(["- [ ] Forged <!-- pa id=fake0001 -->"]);
    expect([forged.status, await forged.json()]).toEqual([422, { error: "unsupported", reason: "new_marker" }]);
    for (const run of [["- [x] Other words <!-- pa id=gone0001 -->", "  - Note: sub"], ["- [ ] Gone <!-- pa id=gone0001 -->"]]) {
      expect((await restore(run)).status).toBe(422);
    }
    expect((await restore(["- [ ] Gone <!-- pa id=gone0001 -->", "  - Note: sub"])).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe("- [ ] Keep <!-- pa id=keep0001 -->\n- [ ] Gone <!-- pa id=gone0001 -->\n  - Note: sub\n- [ ] Next <!-- pa id=next0001 -->\n");
    const twice = await restore(["- [ ] Gone <!-- pa id=gone0001 -->"], 0);
    expect(twice.status).toBe(422);

    const wishes = "# Chat wishes\n\n## Wishes\n\n- ⬜ Keep <!-- pa id=wkep0001 -->\n- ⬜ Gone <!-- pa id=wgon0001 -->\n";
    mkdirSync(join(h.alpha, WISHES_DIR));
    writeFileSync(join(h.alpha, WISHES_DIR, WISHES_FILE), wishes);
    const wishRevision = async () => ((await (await h.call("/api/chat-wishes")).json()) as { projects: { root: string; list: { revision: string } }[] })
      .projects.find((project) => project.root === root)!.list.revision;
    expect((await h.send("POST", "/api/chat-wishes/edit/begin", { root, session })).status).toBe(200);
    const deleted = await h.send("POST", "/api/chat-wishes/wishes", { root, session, revision: await wishRevision(), edit: { type: "delete", line: 6, textMd: "Gone" } });
    expect(deleted.status).toBe(200);
    expect(readFileSync(join(h.alpha, WISHES_DIR, WISHES_FILE), "utf8")).not.toContain("wgon0001");
    const forgedWish = await h.send("POST", "/api/chat-wishes/file", { root, session, revision: await wishRevision(), text: { action: "restore", at: 5, run: ["- ✅ Done already <!-- pa id=wgon0001 -->"] } });
    expect(forgedWish.status).toBe(422);
    const back = await h.send("POST", "/api/chat-wishes/file", { root, session, revision: await wishRevision(), text: { action: "restore", at: 5, run: ["- ⬜ Gone <!-- pa id=wgon0001 -->"] } });
    expect(back.status).toBe(200);
    expect(readFileSync(join(h.alpha, WISHES_DIR, WISHES_FILE), "utf8")).toBe(wishes);
    const restores = h.db.query<{ item_id: string; item_kind: string }, []>(
      "SELECT item_id, item_kind FROM activity_events WHERE type = 'applied' AND item_kind LIKE '%.restore' ORDER BY rowid").all();
    expect(restores).toEqual([{ item_id: "gone0001", item_kind: "todo.restore" }, { item_id: "wgon0001", item_kind: "wish.restore" }]);
  });

  test("list tidy is a dry run: it proposes a diff, writes nothing, and the proposal saves through the guarded sheet write", async () => {
    const tidyComplete: Complete = async (_task, prompt, schema) => {
      const items = JSON.parse(/<list_items>\n(.*)\n<\/list_items>/s.exec(prompt)![1]!) as { key: string; title: string; subPoints: string[] }[];
      const rewritten = items.map((item) => ({ ...item, title: item.title.replace("Review the budget draft", "Review the budget") }));
      return { data: schema.parse({ items: rewritten }), providerId: "anthropic", model: "m" };
    };
    const h = harness({ complete: tidyComplete, discoveryFails: () => false }, tidyComplete);
    const root = realpathSync(h.alpha);
    mkdirSync(join(h.alpha, ".todos"));
    const todosFile = join(h.alpha, ".todos", "README.md");
    const todos = readFileSync(join(import.meta.dir, "fixtures", "tidy", "todos.md"), "utf8");
    writeFileSync(todosFile, todos);
    mkdirSync(join(h.alpha, WISHES_DIR));
    const wishesFile = join(h.alpha, WISHES_DIR, WISHES_FILE);
    const wishes = readFileSync(join(import.meta.dir, "fixtures", "tidy", "wishes.md"), "utf8");
    writeFileSync(wishesFile, wishes);
    const stamps = () => [lstatSync(todosFile).mtimeMs, lstatSync(wishesFile).mtimeMs];
    const before = stamps();

    const todoProposal = ListTidyResponseSchema.parse(await (await h.send("POST", "/api/lists/tidy", { root, list: "todos" })).json());
    const wishProposal = ListTidyResponseSchema.parse(await (await h.send("POST", "/api/lists/tidy", { root, list: "wishes" })).json());
    expect([readFileSync(todosFile, "utf8"), readFileSync(wishesFile, "utf8"), stamps()]).toEqual([todos, wishes, before]);
    expect(h.changed).toEqual([]);
    expect(todoProposal).toMatchObject({ file: ".todos/README.md", changed: true });
    expect(todoProposal.diff).toContain("+- [/] Review the budget <!-- pa id=ffff6666 -->");
    expect(todoProposal.diff).toContain("-- [ ] Issue 7: Migrate the billing table");
    expect(wishProposal).toMatchObject({ file: `${WISHES_DIR}/${WISHES_FILE}`, changed: true });
    expect(wishProposal.diff).toContain("-Every wish from this project's chats, compressed.");
    const listed = (await (await h.call("/api/chat-wishes")).json()) as { projects: { root: string; list: { revision: string } }[] };
    expect(listed.projects.find((project) => project.root === root)?.list.revision).toBe(wishProposal.revision);

    const session = "tidy-session-1";
    expect((await h.send("POST", "/api/todos/edit/begin", { session })).status).toBe(200);
    const saved = await h.send("POST", "/api/todos/file", { root, session, revision: todoProposal.revision, text: todoProposal.text });
    expect(saved.status).toBe(200);
    expect(readFileSync(todosFile, "utf8")).toBe(todoProposal.text);
    const stale = await h.send("POST", "/api/todos/file", { root, session, revision: todoProposal.revision, text: todos });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "stale" }]);
    const again = ListTidyResponseSchema.parse(await (await h.send("POST", "/api/lists/tidy", { root, list: "todos" })).json());
    expect(again).toMatchObject({ changed: false, diff: "" });

    await expectError(await h.send("POST", "/api/lists/tidy", { root: join(h.root, "nowhere"), list: "todos" }), 404, "NOT_FOUND");
    await expectError(await h.send("POST", "/api/lists/tidy", { root, list: "todos", file: ".todos/other.md" }), 404, "NOT_FOUND");
  });

  test("list categorize asks the model and returns a category per key, or 503 when no provider answers", async () => {
    const categorize: Complete = async (_task, prompt, schema) => {
      const items = JSON.parse(/<list_items>\n(.*)\n<\/list_items>/s.exec(prompt)![1]!) as { key: string; text: string }[];
      return { data: schema.parse({ items: items.map(({ key }) => ({ key, category: "infra" })) }), providerId: "anthropic", model: "m" };
    };
    const h = harness(undefined, categorize);
    const response = await h.send("POST", "/api/lists/categorize", { items: [{ key: "0", text: "Renew the TLS certificate" }] });
    expect(await response.json()).toEqual({ categories: [{ key: "0", category: "infra" }] });
    const down = harness(undefined, async () => {
      throw new ProviderError("cli_missing");
    });
    expect((await down.send("POST", "/api/lists/categorize", { items: [{ key: "0", text: "x" }] })).status).toBe(503);
  });

  test("a todos sheet keeps one history copy per session for a .personal-assistant file", async () => {
    const h = harness();
    Bun.spawnSync(["git", "init", "-q", h.alpha]);
    mkdirSync(join(h.alpha, ".personal-assistant"), { recursive: true });
    writeFileSync(join(h.alpha, PA_CONFIG_FILE), stringify({ id: "alpha", map: { todo_target: ".personal-assistant/todos.md" } }));
    const file = join(h.alpha, ".personal-assistant", "todos.md");
    writeFileSync(file, "- [ ] A\n");
    const revision = async () => ((await (await h.call("/api/todos")).json()) as { projects: { revision: string }[] }).projects[0]!.revision;
    const save = async (session: string, text: string) =>
      (await h.send("POST", "/api/todos/file", { root: realpathSync(h.alpha), session, revision: await revision(), text })).status;
    const batches = () => readdirSync(join(h.alpha, ".personal-assistant", "history")).filter(name => name !== "pre-adoption").length;
    expect((await h.send("POST", "/api/todos/edit/begin", { session: "sheet-pa-1" })).status).toBe(200);
    expect(await save("sheet-pa-1", "- [x] A\n")).toBe(200);
    const stamped = readFileSync(file, "utf8");
    expect(stamped).toMatch(/^- \[x\] A <!-- pa id=[0-9a-f]{8} -->\n$/);
    expect(await save("sheet-pa-1", stamped + "- [ ] B\n")).toBe(200);
    const saved = readFileSync(file, "utf8");
    expect(saved).toStartWith(stamped);
    expect(saved.slice(stamped.length)).toMatch(/^- \[ \] B <!-- pa id=[0-9a-f]{8} -->\n$/);
    expect(batches()).toBe(1);
    expect((await h.send("POST", "/api/todos/edit/end", { session: "sheet-pa-1" })).status).toBe(200);
    expect((await h.send("POST", "/api/todos/edit/begin", { session: "sheet-pa-2" })).status).toBe(200);
    expect(await save("sheet-pa-2", stamped)).toBe(200);
    expect(batches()).toBe(2);
  }, 30_000);
});

