import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "work-"));
const root = "/sample project";
const todo = { kind: "todo", id: "task1", revision: "file-v1" };
const wish = { kind: "wish", id: "wish1", revision: "wish-v1" };
const event = {
  id: "event1", ts: "2026-01-01", kind: "todo.set", source: "app", title: null, itemId: todo.id,
  status: "done", text: null, actor: "agent", changes: [{ field: "status", before: "open", after: "done" }],
};
const writes: { path: string; body: unknown }[] = [];
let stale = false;
const server = Bun.serve({
  unix: join(state, "pa.sock"),
  async fetch(req) {
    const { pathname: path, searchParams } = new URL(req.url);
    if (req.method === "POST") {
      writes.push({ path, body: await req.json() });
      if (stale && path.endsWith("/items")) return Response.json({ error: "stale" }, { status: 409 });
      return Response.json(path.endsWith("/file") ? { revision: "new" } : { ok: true });
    }
    if (path === "/api/activity/history" && searchParams.get("root") === root && searchParams.get("id") === todo.id
      && searchParams.get("kind") === "todo" && searchParams.get("includeSubprojects") === "false") return Response.json([event]);
    if (path === "/api/chat-wishes") {
      const row = { line: 4, textMd: "One", status: "none", effectiveStatus: "open", detailMd: null,
        note: null, snoozable: true, subItems: [{ line: 5, text: "Detail" }] };
      return Response.json({ projects: [
        { root: "/unrelated", list: { revision: null, state: "unreadable", sections: [] } },
        { root, list: { revision: wish.revision, state: "ready", sections: [{ wishes: [
          { ...row, id: wish.id }, { ...row, id: "wish2", line: 7 }, { ...row, id: "wish-9", line: 9, snoozable: false },
        ] }] } },
      ] });
    }
    if (path === "/api/todos") {
      const project = { name: "Example", projectId: "demo", path: "tasks", editable: true, revision: "primary" };
      const row = { id: todo.id, line: 3, text: "Do this", file: "other.md", editable: true, fileRevision: todo.revision,
        itemRevision: "item-v1", status: "open", done: false, note: null, linkedWishIds: [], wishCoverage: "full", source: null };
      return Response.json({ version: 1, observedAt: "now", projects: [
        { ...project, root: "/missing", state: "missing", items: [], revision: null, editable: false },
        { ...project, root: "/secret", state: "ready", items: [{ ...row, text: "Hidden" }] },
        { ...project, root, state: "ready", items: [
          row, { ...row, id: "locked", editable: false }, { ...row, id: "copy" }, { ...row, id: "copy", file: "third.md" },
        ] },
      ] });
    }
    return new Response(null, { status: 404 });
  },
});
beforeEach(() => { writes.length = 0; stale = false; });
afterAll(() => { server.stop(true); rmSync(state, { recursive: true, force: true }); });

async function run(operation: string, input: unknown, project = root) {
  const cmd = [process.execPath, join(import.meta.dir, "../src/main.ts"), "work", "--root", project, operation];
  if (operation !== "mcp") cmd.push(JSON.stringify(input));
  const child = Bun.spawn(cmd, { env: { HOME: state, PA_STATE_DIR: state }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  if (typeof input === "string") child.stdin.write(input);
  child.stdin.end();
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

test("scoped snapshots distinguish item, primary and file revisions and keep legacy status", async () => {
  const list = await run("list", { kind: "todo" });
  expect(list.out).not.toContain("Hidden");
  expect(JSON.parse(list.out).revision).toBe("primary");
  expect(JSON.parse(list.out).items[0].revision).toBe(todo.revision);
  expect(JSON.parse((await run("read", { kind: "wish", id: wish.id })).out)).toMatchObject({ status: "none", subpoints: ["Detail"] });
  expect(JSON.parse((await run("history", { kind: "todo", id: todo.id })).out)).toEqual([event]);
  expect(writes).toHaveLength(0);
});

test("rejects ambiguous, stale, read-only, fabricated and out-of-scope targets before a lease", async () => {
  for (const [changes, code] of [
    [{ id: "copy" }, "ambiguous"], [{ revision: "item-v1" }, "stale"], [{ id: "locked" }, "readonly"],
    [{ id: "nope" }, "not_found"], [{ linkedWishIds: ["wish-9"] }, "not_found"], [{ line: 7 }, "invalid_input"],
    [{ text: "x\n- y" }, "invalid_input"], [{ note: "<!-- pa id=fake -->" }, "invalid_input"],
    [{ file: "../elsewhere" }, "invalid_input"], [{ category: "app" }, "invalid_input"],
    [{ waitingOn: "Ana" }, "invalid_input"], [{ waitingOn: "x".repeat(81) }, "invalid_input"],
  ] as const) {
    const result = await run("update", { ...todo, status: "done", ...changes });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.err).error.code).toBe(code);
  }
  expect((await run("list", { kind: "todo" }, ".")).code).toBe(1);
  expect(writes).toHaveLength(0);
});

test("resolves links, sub-points, merge selections and primary creation without accepting file text", async () => {
  expect((await run("update", { ...todo, linkedWishIds: [wish.id], wishCoverage: "partial" })).code).toBe(0);
  expect(writes[1]?.body).toMatchObject({ file: "other.md", revision: todo.revision, strictRevision: true,
    edit: { type: "set", line: 3, current: "Do this", linkedWishIds: [wish.id], wishCoverage: "partial" } });
  expect((await run("subpoint", { ...wish, index: 0, text: null })).code).toBe(0);
  expect(writes[4]?.body).toMatchObject({ edit: { type: "delete_sub", line: 4, subLine: 5, current: "Detail" } });
  expect((await run("merge", { kind: "wish", revision: wish.revision, ids: ["wish2", wish.id] })).code).toBe(0);
  expect(writes[7]).toMatchObject({ path: "/api/chat-wishes/file", body: { text: { lines: [7, 4] } } });
  expect((await run("create", { kind: "todo", revision: "primary", text: "Test" })).code).toBe(0);
  expect(writes[10]?.body).toEqual({ root, session: expect.any(String), revision: "primary", strictRevision: true, edit: { type: "add", text: "Test" } });
  expect((await run("update", { ...todo, waitingOn: " Ana " })).code).toBe(0);
  expect(writes[13]?.body).toMatchObject({ edit: { type: "set", current: "Do this", waitingOn: "Ana" } });
});

test("stdio MCP exposes only pinned tools, rejects overrides and releases a stale write's lease", async () => {
  stale = true;
  const frames = [
    { method: "initialize", params: { protocolVersion: "2025-06-18" } }, { method: "tools/list" },
    ...[{ ...todo, root: "/secret" }, { ...todo, revision: "old" }, todo].map(args =>
      ({ method: "tools/call", params: { name: "pa_delete", arguments: args } })),
  ].map((frame, id) => JSON.stringify({ jsonrpc: "2.0", id, ...frame }));
  const result = await run("mcp", frames.join("\n") + "\n");
  expect(result.err).toBe("");
  const replies = result.out.trim().split("\n").map(line => JSON.parse(line).result);
  expect(replies[0].capabilities).toEqual({ tools: {} });
  expect(replies[1].tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
    "pa_add_subpoint", "pa_create", "pa_delete", "pa_history", "pa_list", "pa_merge", "pa_move", "pa_read", "pa_subpoint", "pa_update",
  ]);
  expect(replies.slice(2).map(r => r.isError && JSON.parse(r.content[0].text).error.code)).toEqual(["invalid_input", "stale", "stale"]);
  expect(writes.map(w => w.path)).toEqual(["/api/todos/edit/begin", "/api/todos/items", "/api/todos/edit/end"]);
  expect(writes[0]?.body).toEqual({ root, session: expect.stringMatching(/^pa-agent-[a-f0-9-]{36}$/) });
  expect(writes[2]?.body).toEqual(writes[0]?.body);
});


test("MCP uses the same item service for reads and successful writes", async () => {
  const frames = [
    { method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { method: "tools/call", params: { name: "pa_read", arguments: { kind: "wish", id: wish.id } } },
    { method: "tools/call", params: { name: "pa_update", arguments: { ...wish, snoozedUntil: null } } },
    { method: "tools/call", params: { name: "pa_update", arguments: { ...todo, category: "app" } } },
    { method: "tools/call", params: { name: "pa_update", arguments: { ...todo, linkedWishIds: [] } } },
  ].map((frame, id) => JSON.stringify({ jsonrpc: "2.0", id, ...frame }));
  const result = await run("mcp", frames.join("\n") + "\n");
  expect(result.code).toBe(0);
  const responses = result.out.trim().split("\n").slice(1).map(line => JSON.parse(JSON.parse(line).result.content[0].text));
  expect(responses[0]).toMatchObject({ id: wish.id, text: "One" });
  expect(responses.slice(1)).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  expect(writes[1]?.body).toMatchObject({ edit: { type: "set", textMd: "One", snoozedUntil: null } });
  expect(writes[4]?.body).toMatchObject({ edit: { type: "set", category: "app" } });
  expect(writes[7]?.body).toMatchObject({ edit: { type: "set", linkedWishIds: [] } });
});
