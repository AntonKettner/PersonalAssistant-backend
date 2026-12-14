import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

test("agent changes survive the real socket round trip and stale edits leave no activity", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pa-agent-")));
  const root = join(home, "projects", "sample");
  const config = join(home, "config");
  const env = { HOME: home, PATH: process.env.PATH ?? "", PA_CONFIG_DIR: config, PA_STATE_DIR: join(home, "state"), PA_TEST_MODE: "1" };
  const cli = join(import.meta.dir, "../src/main.ts");
  const entry = join(import.meta.dir, "../../backend/src/main.ts");
  const path = join(root, ".todos/README.md");
  async function run(operation: string, input: object, success = true) {
    const processArgs = [process.execPath, cli, "work", "--root", root, operation, JSON.stringify(input)];
    const child = Bun.spawn(processArgs, { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code === 0, out + err).toBe(success);
    return success ? JSON.parse(out) as unknown : err + out;
  }

  try {
    for (const dir of [config, join(home, "private"), join(root, ".todos"), join(root, ".chat-wishes")]) mkdirSync(dir, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
    const t3 = join(home, "projects.sqlite");
    using db = new Database(t3);
    db.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, title TEXT, archived_at TEXT, deleted_at TEXT)");
    db.run("INSERT INTO projection_projects VALUES ('sample', ?, 'Sample', NULL, NULL)", [root]);
    writeFileSync(join(config, "config.yaml"), JSON.stringify({
      version: 1, roots: { privat: join(home, "private"), projects: join(home, "projects") },
      threads: { t3_state_db: t3, t3_cli: join(home, "no-t3") }, openwhispr: { db_path: join(home, "absent.db") },
    }));
    writeFileSync(join(config, "routes.yaml"), JSON.stringify({ version: 1, routes: [{ id: "sample", name: "Sample", root_path: root }] }));
    writeFileSync(path, "# Tasks\n\n- [ ] Review draft <!-- pa id=t-sample -->\n");
    writeFileSync(join(root, ".chat-wishes/wishes.md"), "# Wishes\n\n## Features\n\n- ⬜ Search <!-- pa id=w-sample -->\n");
    const server = Bun.spawn([process.execPath, entry], { env, stdout: "pipe", stderr: "pipe", stdin: "pipe" });
    try {
      const first = await server.stdout.getReader().read();
      const { socket } = z.object({ socket: z.string() }).parse(JSON.parse(new TextDecoder().decode(first.value)));
      const target = { kind: "todo", id: "t-sample" };
      const revision = z.object({ revision: z.string() });
      const update = { ...target, ...revision.parse(await run("read", target)), status: "done" };
      await run("update", update);
      const saved = readFileSync(path, "utf8");
      expect(saved).toContain("[x] Review draft");
      const history = await run("history", target);
      expect(history).toMatchObject([{ actor: "agent", changes: [{ field: "status", before: "open", after: "done" }] }]);
      expect(await run("update", { ...update, status: "partly" }, false)).toMatch(/stale|revision|conflict/i);
      expect(readFileSync(path, "utf8")).toBe(saved);
      expect(await run("history", target)).toEqual(history);

      const wishes = { kind: "wish" };
      const list = revision.parse(await run("list", wishes));
      const createdReply = await run("create", { ...wishes, ...list, text: "Faster search" });
      const { items } = z.object({ items: z.array(z.object({ id: z.string(), text: z.string() })) }).parse(await run("list", wishes));
      const added = items.find(row => row.text === "Faster search");
      if (!added) throw new Error("Missing created wish");
      expect(added.id).toBeTruthy();
      expect(createdReply).toEqual({ ok: true, id: added.id });
      expect(await run("history", { ...wishes, id: added.id })).toHaveLength(1);
      const feed = await fetch("http://localhost/api/activity", { unix: socket });
      expect(feed.status).toBe(200);
      const group = z.object({
        source: z.object({ kind: z.literal("agent") }),
        items: z.array(z.object({ itemId: z.string() })),
      });
      const { groups } = z.object({ groups: z.array(group) }).parse(await feed.json());
      expect(groups.flatMap(group => group.items.map(item => item.itemId)).sort()).toEqual([target.id, added.id].sort());

      const wish = { ...wishes, id: added.id };
      const patch = async (item: typeof wish, fields: object) =>
        run("update", { ...item, ...revision.parse(await run("read", item)), ...fields });
      await patch(target, { linkedWishIds: [added.id] });
      await patch(target, { wishCoverage: "partial" });
      await patch(wish, { category: "app" });
      const events = await run("history", wish);
      expect(events).toMatchObject([
        { kind: "wish.meta", changes: [{ field: "category", before: null, after: "app" }] },
        { kind: "wish.links", changes: [{ field: "coverage", before: "full", after: "partial" }] },
        { kind: "wish.links" },
        { kind: "wish.add" },
      ]);
      await patch(wish, { category: "app" });
      expect(await run("history", wish)).toEqual(events);
      await run("add_subpoint", { ...wish, ...revision.parse(await run("read", wish)), text: "Measure latency" });
      await run("move", { ...wish, ...revision.parse(await run("read", wish)), anchor: "w-sample", position: "before" });
      const moved = await run("list", wishes);
      expect(moved).toMatchObject({ items: [{ id: added.id, subpoints: ["Measure latency"] }, { id: "w-sample" }] });
      expect(await run("history", wish)).toContainEqual(expect.objectContaining({
        changes: expect.arrayContaining([expect.objectContaining({ field: "order" })]),
      }));
    } finally {
      server.kill("SIGTERM");
      await server.exited;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
