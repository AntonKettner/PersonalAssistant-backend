import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createChatWishes } from "../src/automations/chatWishes";
import { createProjectLocks } from "../src/core/projectLock";
import { createProviderRunner } from "../src/core/providers";
import { createProjectRegistry, decide, parentOf, type Member } from "../src/core/registry";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { createProjectWriter } from "../src/core/writer";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { createManualProjects } from "../src/main";
import { createTodoSessions } from "../src/todos/todosEdit";
import { createVoiceDispatcher } from "../src/voice/dispatch";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function makeEnv(prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const privat = join(root, "Privat");
  const parentDir = join(privat, "Machine");
  const childDir = join(parentDir, "sub_api");
  const siblingDir = join(privat, "Other");
  for (const d of [configDir, stateDir, parentDir, childDir, siblingDir]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(configDir, "config.yaml"),
    `version: 1\nroots:\n  privat: ${privat}\n  projects: ${join(root, "Projects")}\nrouter:\n  discovery:\n    t3: false\n`,
  );
  writeFileSync(
    join(configDir, "routes.yaml"),
    [
      "version: 1",
      "routes:",
      "  - id: machine",
      "    name: Machine",
      `    root_path: ${parentDir}`,
      "  - id: sub_api",
      "    name: Sub API",
      `    root_path: ${childDir}`,
      "  - id: other",
      "    name: Other",
      `    root_path: ${siblingDir}`,
      "",
    ].join("\n"),
  );
  const settings = loadSettings({ configDir, stateDir, homeDir: root });
  const db = openState(stateDir);
  cleanups.push(() => db.close());
  const registry = createProjectRegistry({ db, settings: settings.get, homeDir: root });
  const locks = createProjectLocks();
  const allowedRoots = () => [privat];
  const todoSessions = createTodoSessions();
  const writer = createProjectWriter({
    db,
    registry,
    allowedRoots,
    backupDir: join(stateDir, "backups"),
    homeDir: root,
    locks,
    hasOpenTodoSession: () => todoSessions.hasActive(),
  });
  const events = createEventHub();
  const secrets = createSecretsStore();
  const providers = createProviderRunner({ db, config: () => settings.get().config, baseEnv: {}, searchPath: () => "" });
  const watcher = createOpenWhisprWatcher({
    db,
    settings,
    read: () => ({ folders: [], notes: [] }),
    providers,
    stateDir,
    homeDir: root,
    registry,
    locks,
    writer,
    hasOpenTodoSession: () => todoSessions.hasActive(),
  });
  const manual = createManualProjects(registry);
  const chatWishes = createChatWishes({
    db,
    providers,
    registry,
    writer: watcher.writer,
    allowedRoots,
    homeDir: root,
    t3: {
      listThreads: async () => [],
      showThread: async () => ({ thread: {}, messages: [] }),
    },
    config: () => ({ enabled: true, fold_interval_min: 30, exclude_roots: [] }),
    discover: () => ({
      ok: true,
      projects: [
        { projectId: "t3-sub-api", name: "Sub API", root: childDir },
        { projectId: "t3-other", name: "Other", root: siblingDir },
      ],
    }),
    manual,
  });
  const dispatcher = createVoiceDispatcher({
    settings: settings.get,
    secrets: secrets.get,
    paBin: () => null,
    resolveCli: () => null,
    notify: events.notify,
    homeDir: root,
    socketPath: join(stateDir, "pa.sock"),
    osascript: async () => true,
    projects: () => registry.catalog(),
  });
  const handler = createApi({
    db,
    settings,
    watcher,
    dispatcher,
    secrets,
    events,
    homeDir: root,
    resolveCli: () => null,
    paBin: () => null,
    todoSessions,
    chatWishes,
  });
  const dummyServer = { timeout: () => {} };
  const call = (path: string) => handler(new Request(`http://localhost${path}`), dummyServer);
  const send = (method: string, path: string, body: unknown) =>
    handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      dummyServer,
    );
  return { root, parentDir, childDir, siblingDir, registry, call, send };
}

describe("Slice 6: Project tree registry & API", () => {
  test("parentOf treats empty-string parentOverride as explicit top-level detachment", () => {
    const members: Member[] = [
      { id: "machine", root: "/a/Machine", name: "Machine", origin: "route", t3Status: "missing", wishes: false, parentOverride: null },
      { id: "sub_api", root: "/a/Machine/sub_api", name: "Sub API", origin: "route", t3Status: "missing", wishes: false, parentOverride: "" },
    ];
    expect(parentOf(members, "sub_api")).toBeNull();
    const decision = decide({ members, aliases: [], allowed: ["/a"] }, { kind: "parent", id: "sub_api", parent: "" });
    expect(decision.ok).toBe(true);
  });

  test("POST /api/projects/parent nests, detaches physically nested children, resets to auto, and rejects cycles/unknowns", async () => {
    const h = makeEnv("pa-tree-api-");

    // Initially sub_api is nested under machine by filesystem path; other is top-level.
    const initialTodos = await (await h.call("/api/todos")).json() as {
      projects: Array<{ projectId: string; parentId?: string | null; parentOverride?: string | null }>;
    };
    expect(initialTodos.projects.find((p) => p.projectId === "sub_api")?.parentId).toBe("machine");
    expect(initialTodos.projects.find((p) => p.projectId === "other")?.parentId).toBeNull();

    // Nest "other" under "machine".
    const nestRes = await h.send("POST", "/api/projects/parent", { projectId: "other", parentId: "machine" });
    expect(nestRes.status).toBe(200);
    expect(await nestRes.json()).toEqual({ ok: true, projectId: "other", parentId: "machine", parentOverride: "machine" });

    // Cycle attempt: moving "machine" under "other" must fail with 409 cycle.
    const cycleRes = await h.send("POST", "/api/projects/parent", { projectId: "machine", parentId: "other" });
    expect(cycleRes.status).toBe(409);
    expect((await cycleRes.json() as { error: string }).error).toBe("cycle");

    // Self-parent or unknown project must fail with 404 unknown.
    const selfRes = await h.send("POST", "/api/projects/parent", { projectId: "other", parentId: "other" });
    expect(selfRes.status).toBe(404);
    const missingRes = await h.send("POST", "/api/projects/parent", { projectId: "nope", parentId: "machine" });
    expect(missingRes.status).toBe(404);

    // Detach physically nested "sub_api" to top level (parentId: null -> parentOverride: "").
    const detachRes = await h.send("POST", "/api/projects/parent", { projectId: "sub_api", parentId: null });
    expect(detachRes.status).toBe(200);
    expect(await detachRes.json()).toEqual({ ok: true, projectId: "sub_api", parentId: null, parentOverride: "" });

    // Reset "sub_api" to automatic filesystem nesting.
    const resetRes = await h.send("POST", "/api/projects/parent", { projectId: "sub_api", parentId: null, reset: true });
    expect(resetRes.status).toBe(200);
    expect(await resetRes.json()).toEqual({ ok: true, projectId: "sub_api", parentId: "machine", parentOverride: null });
  });

  test("GET /api/chat-wishes includes registryId/parentId and surfaces a parent without its own wishes.md", async () => {
    const h = makeEnv("pa-tree-wishes-");
    mkdirSync(join(h.childDir, ".chat-wishes"), { recursive: true });
    writeFileSync(join(h.childDir, ".chat-wishes", "wishes.md"), "# Chat wishes\n\n## Core\n\n- ⬜ Child wish\n");

    const res = await h.call("/api/chat-wishes");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      projects: Array<{
        projectId: string;
        registryId?: string | null;
        parentId?: string | null;
        name: string;
        list: { state: string };
      }>;
    };
    const child = body.projects.find((p) => p.registryId === "sub_api");
    const parent = body.projects.find((p) => p.registryId === "machine");
    expect(child).toBeDefined();
    expect(child?.parentId).toBe("machine");
    expect(parent).toBeDefined();
    expect(parent?.name).toBe("Machine");
    expect(parent?.parentId).toBeNull();
    expect(parent?.list.state).toBe("missing");
  });
});
