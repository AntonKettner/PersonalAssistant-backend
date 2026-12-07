import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createChatWishes } from "../src/automations/chatWishes";
import { createParentSuggestions } from "../src/core/parentSuggestions";
import { createProjectLocks } from "../src/core/projectLock";
import { createProviderRunner, type Complete } from "../src/core/providers";
import { createProjectRegistry } from "../src/core/registry";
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

const serverLike = { timeout() {} };

function makeEnv(prefix: string, complete: Complete) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  const privat = join(root, "Privat");
  const umbrellaDir = join(privat, "Habermas");
  const otherDir = join(privat, "Notes");
  for (const d of [configDir, stateDir, umbrellaDir, otherDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(umbrellaDir, "README.md"), "# Habermas\n\nUmbrella project for the Habermas platform.\n");
  writeFileSync(
    join(configDir, "config.yaml"),
    `version: 1\nroots:\n  privat: ${privat}\n  projects: ${join(root, "Projects")}\nrouter:\n  discovery:\n    t3: false\n`,
  );
  writeFileSync(
    join(configDir, "routes.yaml"),
    [
      "version: 1",
      "routes:",
      "  - id: habermas",
      "    name: Habermas",
      `    root_path: ${umbrellaDir}`,
      "  - id: notes",
      "    name: Notes",
      `    root_path: ${otherDir}`,
      "",
    ].join("\n"),
  );
  const settings = loadSettings({ configDir, stateDir, homeDir: root });
  const db = openState(stateDir);
  cleanups.push(() => db.close());
  const registry = createProjectRegistry({ db, settings: settings.get, homeDir: root });
  const parentSuggestions = createParentSuggestions({
    db,
    registry,
    settings: settings.get,
    complete,
    homeDir: root,
  });
  registry.onInserted((ids) => parentSuggestions.enqueue(ids));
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
    discover: () => ({ ok: true, projects: [] }),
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
    chatWishes,
    parentSuggestions,
    todoSessions,
  });
  return { root, privat, umbrellaDir, db, registry, parentSuggestions, handler };
}

describe("AI parent suggestions", () => {
  test("initial seeding does not call AI, while adding a new project suggests a parent and accept nests it", async () => {
    const calls: string[] = [];
    const complete: Complete = async (_task, prompt, schema) => {
      calls.push(prompt);
      return {
        data: schema.parse({
          parent_id: "habermas",
          confidence: 0.92,
          reason: "Frontend companion repo for Habermas.",
        }),
        providerId: "anthropic",
        model: "test-model",
      };
    };
    const env = makeEnv("pa-parent-suggest-", complete);

    // Initial seed must not invoke AI.
    expect(env.registry.list().length).toBe(2);
    await env.parentSuggestions.flush();
    expect(calls.length).toBe(0);

    const newDir = join(env.privat, "habermas-frontend");
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(newDir, "README.md"), "# Habermas Frontend\n\nWeb UI for the Habermas platform.\n");

    const addRes = await env.handler(
      new Request("http://localhost/api/chat-wishes/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Habermas Frontend", root: newDir }),
      }),
      serverLike,
    );
    expect(addRes.status).toBe(201);
    await env.parentSuggestions.flush();
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("habermas");
    expect(calls[0]).toContain("Habermas Frontend");

    const listRes = await env.handler(new Request("http://localhost/api/projects/parent-suggestions"), serverLike);
    expect(listRes.status).toBe(200);
    const listed = await listRes.json() as {
      version: number;
      suggestions: Array<{
        projectId: string;
        projectName: string;
        suggestedParentId: string;
        suggestedParentName: string;
        reason: string;
        confidence: number;
      }>;
    };
    expect(listed.version).toBe(1);
    expect(listed.suggestions).toHaveLength(1);
    const suggestion = listed.suggestions[0]!;
    expect(suggestion.projectName).toBe("Habermas Frontend");
    expect(suggestion.suggestedParentId).toBe("habermas");
    expect(suggestion.suggestedParentName).toBe("Habermas");
    expect(suggestion.reason).toBe("Frontend companion repo for Habermas.");

    // Mismatched expected parent returns 409 conflict.
    const conflictRes = await env.handler(
      new Request("http://localhost/api/projects/parent-suggestions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: suggestion.projectId, action: "accept", suggestedParentId: "notes" }),
      }),
      serverLike,
    );
    expect(conflictRes.status).toBe(409);

    // Accepting nests the project in the registry and clears pending suggestions.
    const acceptRes = await env.handler(
      new Request("http://localhost/api/projects/parent-suggestions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: suggestion.projectId,
          action: "accept",
          suggestedParentId: "habermas",
        }),
      }),
      serverLike,
    );
    expect(acceptRes.status).toBe(200);
    const accepted = await acceptRes.json() as { ok: boolean; parentId: string | null; parentOverride: string | null };
    expect(accepted.ok).toBe(true);
    expect(accepted.parentId).toBe("habermas");
    expect(accepted.parentOverride).toBe("habermas");

    const afterList = await (await env.handler(new Request("http://localhost/api/projects/parent-suggestions"), serverLike)).json() as {
      suggestions: unknown[];
    };
    expect(afterList.suggestions).toHaveLength(0);
  });

  test("dismissing leaves project top-level and does not re-suggest", async () => {
    let calls = 0;
    const complete: Complete = async (_task, _prompt, schema) => {
      calls++;
      return {
        data: schema.parse({ parent_id: "habermas", confidence: 0.85, reason: "Related name." }),
        providerId: "anthropic",
        model: "test-model",
      };
    };
    const env = makeEnv("pa-parent-dismiss-", complete);
    env.registry.list();

    const dir = join(env.privat, "habermas-sandbox");
    mkdirSync(dir, { recursive: true });
    expect(env.registry.addToWishes("Habermas Sandbox", dir)).toBe("ok");
    await env.parentSuggestions.flush();
    expect(calls).toBe(1);

    const pending = env.parentSuggestions.listPending();
    expect(pending).toHaveLength(1);
    const projectId = pending[0]!.projectId;

    const dismissRes = await env.handler(
      new Request("http://localhost/api/projects/parent-suggestions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, action: "dismiss" }),
      }),
      serverLike,
    );
    expect(dismissRes.status).toBe(200);
    expect(env.parentSuggestions.listPending()).toHaveLength(0);
    expect(env.registry.list(true).find((p) => p.id === projectId)?.parent).toBeNull();

    // Re-enqueuing the same project does not call AI again.
    env.parentSuggestions.enqueue([projectId]);
    await env.parentSuggestions.flush();
    expect(calls).toBe(1);
  });

  test("skips AI when project already has a filesystem parent, low confidence, null parent, or provider failure", async () => {
    let mode: "low" | "null" | "error" = "low";
    let calls = 0;
    const complete: Complete = async (_task, _prompt, schema) => {
      calls++;
      if (mode === "error") throw new Error("provider unavailable");
      if (mode === "null") {
        return {
          data: schema.parse({ parent_id: null, confidence: 0.9, reason: "Independent project." }),
          providerId: "anthropic",
          model: "test-model",
        };
      }
      return {
        data: schema.parse({ parent_id: "habermas", confidence: 0.4, reason: "Weak overlap." }),
        providerId: "anthropic",
        model: "test-model",
      };
    };
    const env = makeEnv("pa-parent-skip-", complete);
    env.registry.list();

    // Child nested on disk under Habermas already has parent = "habermas", so AI is skipped.
    const nestedDir = join(env.umbrellaDir, "nested-sub");
    mkdirSync(nestedDir, { recursive: true });
    expect(env.registry.addToWishes("Nested Sub", nestedDir)).toBe("ok");
    await env.parentSuggestions.flush();
    expect(calls).toBe(0);

    // Low confidence stores nothing.
    const dirLow = join(env.privat, "proj-low");
    mkdirSync(dirLow, { recursive: true });
    expect(env.registry.addToWishes("Proj Low", dirLow)).toBe("ok");
    await env.parentSuggestions.flush();
    expect(calls).toBe(1);
    expect(env.parentSuggestions.listPending()).toHaveLength(0);

    // Null parent stores nothing.
    mode = "null";
    const dirNull = join(env.privat, "proj-null");
    mkdirSync(dirNull, { recursive: true });
    expect(env.registry.addToWishes("Proj Null", dirNull)).toBe("ok");
    await env.parentSuggestions.flush();
    expect(calls).toBe(2);
    expect(env.parentSuggestions.listPending()).toHaveLength(0);

    // Provider error is swallowed cleanly.
    mode = "error";
    const dirErr = join(env.privat, "proj-err");
    mkdirSync(dirErr, { recursive: true });
    expect(env.registry.addToWishes("Proj Err", dirErr)).toBe("ok");
    await env.parentSuggestions.flush();
    expect(calls).toBe(3);
    expect(env.parentSuggestions.listPending()).toHaveLength(0);
  });

  test("manual parent change reconciles pending suggestion, and cycle/delete invalidates it", async () => {
    const complete: Complete = async (_task, _prompt, schema) => ({
      data: schema.parse({ parent_id: "habermas", confidence: 0.9, reason: "Related." }),
      providerId: "anthropic",
      model: "test-model",
    });
    const env = makeEnv("pa-parent-reconcile-", complete);
    env.registry.list();

    const dir1 = join(env.privat, "companion-one");
    const dir2 = join(env.privat, "companion-two");
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });

    expect(env.registry.addToWishes("Companion One", dir1)).toBe("ok");
    await env.parentSuggestions.flush();
    const id1 = env.parentSuggestions.listPending()[0]!.projectId;

    // Manual reparent clears pending suggestion.
    const manualRes = await env.handler(
      new Request("http://localhost/api/projects/parent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: id1, parentId: "notes" }),
      }),
      serverLike,
    );
    expect(manualRes.status).toBe(200);
    expect(env.parentSuggestions.listPending()).toHaveLength(0);

    // Cycle formed before accept: listPending hides it and accept returns 409 and dismisses.
    expect(env.registry.addToWishes("Companion Two", dir2)).toBe("ok");
    await env.parentSuggestions.flush();
    const id2 = env.parentSuggestions.listPending()[0]!.projectId;
    expect(env.registry.setParent( "habermas", id2)).toBe(true);
    expect(env.parentSuggestions.listPending()).toHaveLength(0);

    const cycleRes = await env.handler(
      new Request("http://localhost/api/projects/parent-suggestions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: id2, action: "accept" }),
      }),
      serverLike,
    );
    expect(cycleRes.status).toBe(409);

    // Deleting a project cleans up its suggestion row.
    expect(env.registry.removeRoot(dir2)).toBe(true);
    const remaining = env.db.query<{ c: number }, [string]>(
      "SELECT COUNT(*) AS c FROM project_parent_suggestions WHERE project_id = ?",
    ).get(id2);
    expect(remaining?.c).toBe(0);
  });
});
