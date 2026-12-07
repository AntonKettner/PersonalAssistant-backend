import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadValidated } from "@pa/shared/paths";
import { projectSummaries, routeFor } from "../src/core/catalog";
import { createManualProjects } from "../src/main";
import { type Change, createProjectRegistry, decide, type Member, planRoutes, RegistryConflictError, type RegistryState, routesHash, step, wishesEligible } from "../src/core/registry";
import { loadSettings } from "../src/core/settings";
import { bindRoots } from "../src/threads/binding";
import { getKv, openState, setKv } from "../src/core/state";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

// A tree shaped like a real one: a parent project with sub-repos, a folder linking two repos, backups, worktrees and copies.
function realTree() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pa-registry-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const dir = (path: string) => {
    mkdirSync(join(home, path), { recursive: true });
    return join(home, path);
  };
  const parent = dir("Privat/Machine");
  dir("Privat/Machine/local/.todos");
  dir("Privat/Machine/.chat-wishes");
  const touch = (path: string) => writeFileSync(join(home, path), "- [ ] x\n");
  for (const path of ["Machine/local/.todos/backlog.md", "Machine/local/.todos/notes.txt", "Machine/.chat-wishes/wishes.md", "Machine/.chat-wishes/cache.md"]) {
    touch(`Privat/${path}`);
  }
  const subs = ["machine_frontend", "machine_api", "machine_core"].map((name) => {
    dir(`Privat/Machine/${name}/.git`);
    dir(`Privat/Machine/${name}/.chat-wishes`);
    return join(parent, name);
  });
  dir("Privat/Machine/machine_api/.todos");
  const linker = dir("Privat/Linker");
  dir("Privat/Linker/.todos");
  dir("Privat/Linker/.chat-wishes");
  touch("Privat/Linker/.todos/README.md");
  const app = dir("Privat/app-repo");
  dir("Privat/app-repo/.git");
  dir("Privat/app-repo/.chat-wishes");
  dir("Privat/app-repo/node_modules/pkg/.todos");
  dir("Privat/app-repo/src/deep/.todos");
  dir("Privat/app-repo/a/b/c/.todos");
  for (const path of ["node_modules/pkg/.todos", "src/deep/.todos", "a/b/c/.todos"]) touch(`Privat/app-repo/${path}/list.md`);
  const backend = dir("Privat/backend-repo");
  dir("Privat/backend-repo/.git");
  symlinkSync("../app-repo", join(linker, "app"));
  symlinkSync("../backend-repo", join(linker, "backend"));
  const backup = dir("Privat/app-repo-backup");
  const worktree = dir("Privat/app-repo-wt");
  const copy = dir("Privat/app-repo-copy");
  writeFileSync(join(copy, ".git"), "gitdir: ../app-repo/.git/worktrees/copy");
  const personal = dir("Privat/Personal");
  const nested = dir("Projects/client_work/client_work");
  dir("Projects/client_work/client_work/.git");
  const scaffolded = dir("Privat/scaffolded");
  const notes = dir("Privat/Notes");
  const outside = dir("Elsewhere");
  const t3Path = join(home, "t3.db");
  const t3 = new Database(t3Path);
  cleanups.push(() => t3.close());
  t3.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, title TEXT, archived_at TEXT, deleted_at TEXT)");
  for (const path of [parent, ...subs, linker, app, backend, backup, worktree, copy, personal, nested, join(home, ".t3", "scratch")]) {
    t3.run("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL, NULL)", [`t3:${path}`, path]);
  }
  const settings = loadValidated({ version: 1, roots: { privat: join(home, "Privat"), projects: join(home, "Projects") }, threads: { t3_state_db: t3Path } },
    { version: 1, routes: [{ id: "personal", name: "Personal", root_path: "~/Privat/Personal" }] }, home);
  const db = openState(dir("state"));
  cleanups.push(() => db.close());
  return { home, db, t3, t3Path, settings, parent, subs, linker, app, backend, personal, nested, scaffolded, notes, outside };
}

function file(db: Database, noteId: number, id: string | null, root: string | null) {
  db.run(`INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, routed_project_id, routed_root, updated_at)
    VALUES (?, ?, ?, 1, ?, ?, ?)`, [noteId, id ? "done" : "preexisting", `sha-${noteId}`, id, root, noteId]);
}

test("the registry keeps today's ids for a real tree, nests sub-repos, links repos and maps files without touching disk", () => {
  const t = realTree();
  file(t.db, 1, "machine-frontend", t.subs[0] ?? null);
  file(t.db, 2, "machine-old", t.parent);
  file(t.db, 3, "client-work", t.nested);
  file(t.db, 4, "personal", t.personal);
  file(t.db, 5, null, null);
  file(t.db, 6, "scaffolded", t.scaffolded);
  t.db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
    VALUES ('choose', 5, '', 'S', 'slug', '["machine-api","app-repo"]', 'R', 'pending', 1)`);
  t.db.run(`INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at,
    kind, filed_project_id, ownership_json) VALUES ('review', 6, '', 'S', 'slug', '[]', 'R', 'pending', 2, 'review_new_project', 'scaffolded', ?)`,
  [JSON.stringify({ root: t.scaffolded, route: { id: "scaffolded" } })]);
  setKv(t.db, "openwhispr_synthesis:2", JSON.stringify({ sha: "sha-2", routeId: "machine-old", output: {} }));
  setKv(t.db, "automations.chat_wishes.projects", JSON.stringify([{ name: "Loose notes", root: t.notes }, { name: "Away", root: t.outside },
    { name: "Personal", root: t.personal }]));

  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  const entries = registry.list();
  const byRoot = new Map(entries.map((entry) => [entry.root, entry]));
  expect(Object.fromEntries(entries.map(({ root, id }) => [root.slice(t.home.length + 1), id]))).toEqual({
    "Privat/Linker": "linker",
    "Privat/Notes": "notes",
    "Privat/Machine": "machine-old",
    "Privat/Machine/machine_api": "machine-api",
    "Privat/Machine/machine_core": "machine-core",
    "Privat/Machine/machine_frontend": "machine-frontend",
    "Privat/Personal": "personal",
    "Privat/app-repo": "app-repo",
    "Privat/backend-repo": "backend-repo",
    "Privat/scaffolded": "scaffolded",
    "Projects/client_work/client_work": "client-work",
  });
  expect(byRoot.get(t.notes)).toMatchObject({ origin: "manual", wishes: true, name: "Loose notes", t3ProjectId: null });
  expect(byRoot.get(t.personal)).toMatchObject({ origin: "route", wishes: true, t3ProjectId: `t3:${t.personal}` });

  expect(t.subs.map((root) => byRoot.get(root)?.parent)).toEqual(["machine-old", "machine-old", "machine-old"]);
  expect([t.app, t.backend, t.linker, t.parent].map((root) => byRoot.get(root)?.parent)).toEqual(["linker", "linker", null, null]);

  const map = (root: string) => byRoot.get(root)?.fileMap.map(({ kind, path }) => `${kind}:${path}`);
  expect(map(t.parent)).toEqual([
    "wishes:.chat-wishes/wishes.md", "inbox:.chat-wishes/cache.md", "todos:local/.todos/backlog.md",
  ]);
  expect(map(t.personal)).toEqual([
    "todo_target:.todos/README.md", "timeline:.meetings/timeline.md", "meetings:.meetings", "raw_transcripts:.meetings/raw",
  ]);
  expect(map(t.app)).toContain("todos:src/deep/.todos/list.md");
  expect(map(t.app)?.some((entry) => entry.includes("node_modules") || entry.includes("a/b/c"))).toBe(false);
  expect(map(t.linker)).toContain("todos:.todos/README.md");
  expect(map(t.linker)).toContain("todo_target:.todos/README.md");

  const rows = t.db.query<{ note_id: number; routed_project_id: string; routed_root: string }, []>(
    "SELECT note_id, routed_project_id, routed_root FROM note_sync_state WHERE routed_project_id IS NOT NULL").all();
  for (const row of rows) {
    expect(registry.resolve(row.routed_project_id, row.routed_root)).toMatchObject({ route: { id: row.routed_project_id }, root: row.routed_root });
  }
  const triage = t.db.query<{ candidates_json: string; filed_project_id: string | null }, []>("SELECT candidates_json, filed_project_id FROM triage_items").all();
  for (const { candidates_json, filed_project_id } of triage) {
    const ids = [...JSON.parse(candidates_json), ...(filed_project_id ? [filed_project_id] : [])];
    expect(projectSummaries((id) => registry.resolve(id), ids).map(({ id }) => id)).toEqual(ids);
  }
  const replay = JSON.parse(getKv(t.db, "openwhispr_synthesis:2") ?? "{}");
  expect(registry.resolve(replay.routeId, t.parent)?.root).toBe(t.parent);
  expect(registry.resolve("machine")).toMatchObject({ route: { id: "machine-old" }, root: t.parent });
});

test("ids stay frozen as T3 changes; a removed T3 project stays registered and only then becomes removable", () => {
  const t = realTree();
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  const before = new Map(registry.list().map(({ id, root }) => [root, id]));
  const twin = join(t.home, "Projects", "other", "machine_api");
  mkdirSync(twin, { recursive: true });
  t.t3.run("INSERT INTO projection_projects VALUES ('twin', ?, NULL, NULL, NULL)", [twin]);
  t.t3.run("DELETE FROM projection_projects WHERE workspace_root = ?", [t.linker]);
  const after = registry.list(true);
  for (const [root, id] of before) expect(after.find((entry) => entry.root === root)?.id).toBe(id);
  const added = after.find(({ root }) => root === twin);
  expect(added?.id).toMatch(/^machine-api-[0-9a-f]{6}$/);
  expect(added?.name).toBe("other/machine_api");
  const linker = after.find(({ root }) => root === t.linker);
  expect(linker).toMatchObject({ id: "linker", t3ProjectId: null });
  expect(registry.removeRoot(t.personal)).toBe(false);
  expect(registry.removeRoot(t.app)).toBe(false);
  expect(registry.removeRoot(t.linker)).toBe(true);
  expect(registry.list(true).find(({ root }) => root === t.app)?.parent).toBeNull();
  expect(registry.setParent("app-repo", "backend-repo")).toBe(true);
  expect(registry.list(true).find(({ root }) => root === t.app)?.parent).toBe("backend-repo");
});

test("registering a folder never rescans a map, and a project map regenerates only on request", () => {
  const t = realTree();
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  registry.list();
  mkdirSync(join(t.personal, ".todos"));
  writeFileSync(join(t.personal, ".todos", "week.md"), "- [ ] x\n");
  expect(registry.register({ name: "Loose", root: t.notes, origin: "manual" })).toBe("notes");
  expect(registry.register({ name: "Again", root: t.notes, origin: "manual" })).toBe("notes");
  expect(registry.register({ name: "Other", root: t.notes, origin: "route", id: "other" })).toBeNull();
  const personal = () => registry.list(true).find(({ id }) => id === "personal")?.fileMap.map(({ path }) => path);
  expect(personal()).not.toContain(".todos/week.md");
  registry.regenerateMap("personal");
  expect(personal()).toContain(".todos/week.md");
});

const member = (id: string, root: string, more: Partial<Member> = {}): Member =>
  ({ id, root, name: id, origin: "t3", t3Status: "missing", wishes: false, parentOverride: null, ...more });
const base: RegistryState = {
  allowed: ["/r"],
  t3Readable: true,
  members: [
    member("a", "/r/a", { origin: "route" }), member("b", "/r/b", { t3Status: "verified" }), member("c", "/r/c"),
    member("amb", "/r/amb", { t3Status: "ambiguous" }),
    member("m", "/r/m", { origin: "manual", wishes: true }), member("mt3", "/r/mt3", { origin: "manual", wishes: true, t3Status: "verified" }),
    member("w", "/r/w", { origin: "route", wishes: true }),
    member("rb", "/r/rb", { origin: "route", t3Status: "verified" }), member("p", "/r/p"), member("q", "/r/p/q"),
    member("x", "/r/x"), member("y", "/r/y", { parentOverride: "x" }),
  ],
  aliases: [{ id: "old", root: "/r/b", project: "b" }],
};

test.each<[string, Change, string]>([
  ["A: a root outside the configured roots is refused", { kind: "register", root: "/elsewhere/x", origin: "manual" }, "refused:outside"],
  ["A: roots compare case-insensitively inside an admitted root", { kind: "register", root: "/r/A", origin: "t3" }, "a:"],
  ["A: confinement is exact-case", { kind: "register", root: "/R/evil", origin: "manual" }, "refused:outside"],
  ["A: a new folder gets today's slug", { kind: "register", root: "/r/new", origin: "t3" }, "new:insert"],
  ["C: a new route on another project's root is refused", { kind: "route", id: "n", root: "/r/a", known: false }, "refused:owned"],
  ["C: a changed route root is a move", { kind: "route", id: "a", root: "/r/a2", known: true }, "a:move"],
  ["C: a new route can't take a route project's id", { kind: "route", id: "a", root: "/r/a2", known: false }, "refused:id_taken"],
  ["C: a known route can't take a T3 project's frozen id", { kind: "route", id: "c", root: "/r/c2", known: true }, "refused:id_taken"],
  ["C: a former id stays reserved", { kind: "route", id: "old", root: "/r/z", known: false }, "refused:id_taken"],
  ["C: a scaffold can't take a used id", { kind: "register", root: "/r/z", origin: "route", id: "m" }, "refused:id_taken"],
  ["C: invalid slug id is refused", { kind: "register", root: "/r/z", origin: "t3", id: "Bad ID!" }, "refused:unknown"],
  ["D: a route on a T3 project's own root makes it a route", { kind: "route", id: "c", root: "/r/c", known: false }, "c:origin=route"],
  ["D: a route project without T3 is addable in Wishes", { kind: "register", root: "/r/a", origin: "manual", wishes: true }, "a:wishes=true"],
  ["D: a project already in Wishes is not added twice", { kind: "register", root: "/r/m", origin: "manual", wishes: true }, "refused:exists"],
  ["D: a removed route keeps its Wishes membership", { kind: "unroute", id: "w" }, "w:origin=manual"],
  ["D: a removed route keeps its T3 membership", { kind: "unroute", id: "rb" }, "rb:origin=t3"],
  ["D: a removed route with nothing else leaves", { kind: "unroute", id: "a" }, "a:delete"],
  ["D: removing from Wishes keeps the route", { kind: "unwish", id: "w" }, "w:wishes=false"],
  ["D: removing a hand-added folder deletes it", { kind: "unwish", id: "m" }, "m:delete"],
  ["D: unwishing a T3-bound manual folder promotes origin to t3", { kind: "unwish", id: "mt3" }, "mt3:wishes=false,origin=t3"],
  ["D: a T3 project T3 no longer lists is removable", { kind: "unwish", id: "c" }, "c:delete"],
  ["D: a live T3 project is not removable", { kind: "unwish", id: "b" }, "refused:unknown"],
  ["D: an ambiguous T3 project is not removable", { kind: "unwish", id: "amb" }, "refused:unknown"],
  ["G: a parent nested inside its child is refused", { kind: "parent", id: "p", parent: "q" }, "refused:cycle"],
  ["G: an override cycle is refused", { kind: "parent", id: "x", parent: "y" }, "refused:cycle"],
  ["G: an acyclic override is accepted", { kind: "parent", id: "a", parent: "b" }, "a:parent=b"],
])("%s", (_name, change, expected) => {
  const decision = decide(base, change);
  const ops = decision.ok ? decision.ops.map((op) => {
    if (op.op === "origin") return `origin=${op.origin}`;
    if (op.op === "wishes") return `wishes=${op.on}`;
    if (op.op === "parent") return `parent=${op.parent}`;
    return op.op;
  }).join(",") : "";
  expect(decision.ok ? `${decision.id}:${ops}` : `refused:${decision.code}`).toBe(expected);
});

test.each<[string, { id: string; root: string | null }[], { id: string; root: string | null }[], string | null]>([
  ["two new routes on one root conflict", [], [{ id: "n1", root: "/r/n" }, { id: "n2", root: "/r/N" }], "/r/N already belongs to project \"n1\""],
  ["a new route on an owned root conflicts", [], [{ id: "n", root: "/r/c" }], "/r/c already belongs to project \"c\""],
  ["an unchanged hand-edited route never locks the save", [{ id: "n", root: "/r/c" }], [{ id: "n", root: "/r/c" }, { id: "k", root: "/r/k" }], null],
  ["a removed route frees its root for a new one", [{ id: "a", root: "/r/a" }], [{ id: "n", root: "/r/a" }], null],
  ["a removed route kept by T3 still owns its root", [{ id: "rb", root: "/r/rb" }], [{ id: "n", root: "/r/rb" }], "/r/rb already belongs to project \"rb\""],
  ["a move onto a root moved away from in the same save is decided in order", [{ id: "a", root: "/r/a" }],
    [{ id: "a", root: "/r/a2" }, { id: "n", root: "/r/a" }], null],
  ["a new route with null root (dangling symlink) is refused", [], [{ id: "dangling", root: null }], "Invalid folder"],
  ["a chain move works regardless of input order", [{ id: "a", root: "/r/a" }, { id: "w", root: "/r/w" }],
    [{ id: "a", root: "/r/w" }, { id: "w", root: "/r/w2" }], null],
  ["a cyclic swap between two routes conflicts", [{ id: "a", root: "/r/a" }, { id: "w", root: "/r/w" }],
    [{ id: "a", root: "/r/w" }, { id: "w", root: "/r/a" }], "/r/w already belongs to project \"w\""],
])("routes: %s", (_name, previous, next, conflict) => {
  expect(planRoutes(base, previous, next).conflict).toBe(conflict);
});

test("B: former ids resolve at their root, also when another root holds the id, and a Settings move keeps old lookups", () => {
  const t = realTree();
  file(t.db, 1, "personal", t.app);
  file(t.db, 2, "app-old", t.app);
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  expect(registry.list().find(({ root }) => root === t.app)?.id).toBe("app-old");
  expect(registry.resolve("personal", t.app)).toMatchObject({ root: t.app, route: { id: "app-old" } });
  expect(registry.resolve("app-old", t.app)).toMatchObject({ root: t.app, route: { id: "app-old" } });
  expect(registry.resolve("personal", t.personal)).toMatchObject({ root: t.personal, route: { id: "personal", name: "Personal" } });
  expect(registry.resolve("personal")?.root).toBe(t.personal);

  const moved = join(t.home, "Privat", "Personal2");
  mkdirSync(moved);
  const routes = t.settings.routes.routes;
  const next = routes.map((route) => ({ ...route, root_path: moved }));
  registry.applyRoutes(routes, next);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: next } };
  expect(registry.resolve("personal", t.personal)).toMatchObject({ root: moved, route: { id: "personal" } });
  expect(registry.list(true).find(({ id }) => id === "personal")?.fileMap.length).toBeGreaterThan(0);
});

test("C, D, H: settings saves decide against the registry, keep both memberships, and map new routes", () => {
  const t = realTree();
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  registry.list();
  const solo = join(t.home, "Privat", "solo");
  mkdirSync(join(solo, ".todos"), { recursive: true });
  writeFileSync(join(solo, ".todos", "now.md"), "- [ ] x\n");
  const previous = t.settings.routes.routes;
  const [personal] = previous;
  if (!personal) throw new Error("Expected the personal route");
  const withSolo = [...previous, { ...personal, id: "solo", name: "Solo", root_path: solo }];
  expect(registry.checkRoutes(previous, [...withSolo, { ...personal, id: "twin", root_path: solo }])).toContain("already belongs");
  expect(registry.checkRoutes(previous, withSolo.map((route) => route.id === "solo" ? { ...route, root_path: t.app } : route))).toContain("app-repo");
  expect(registry.checkRoutes(previous, withSolo.map((route) => route.id === "solo" ? { ...route, id: "linker" } : route))).toContain("linker");
  expect(() => registry.applyRoutes(previous, withSolo.map((route) => route.id === "solo" ? { ...route, root_path: t.app } : route)))
    .toThrow(RegistryConflictError);
  registry.applyRoutes(previous, withSolo);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: withSolo } };
  const entry = () => registry.list(true).find(({ id }) => id === "solo");
  expect(entry()).toMatchObject({ origin: "route", wishes: false });
  expect(entry()?.fileMap).toContainEqual({ kind: "todos", path: ".todos/now.md" });
  expect(registry.addToWishes("Solo", solo)).toBe("ok");
  expect(registry.addToWishes("Solo", solo)).toBe("exists");
  expect(registry.addToWishes("Away", t.outside)).toBe("invalid_root");
  expect(registry.removeRoot(solo)).toBe(true);
  expect(entry()).toMatchObject({ origin: "route", wishes: false });
  expect(registry.addToWishes("Solo", solo)).toBe("ok");
  registry.applyRoutes(withSolo, previous);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: previous } };
  expect(entry()).toMatchObject({ origin: "manual", wishes: true });
});

test("E: the one-time import never runs again, even after the table is emptied", () => {
  const t = realTree();
  file(t.db, 1, "app-old", t.app);
  setKv(t.db, "automations.chat_wishes.projects", JSON.stringify([{ name: "Loose notes", root: t.notes }]));
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  expect(registry.list().some(({ root }) => root === t.notes)).toBe(true);
  t.db.run("DELETE FROM project_registry");
  t.db.run("DELETE FROM project_alias");
  const again = registry.list(true);
  expect(again.some(({ root }) => root === t.notes)).toBe(false);
  expect(again.find(({ root }) => root === t.app)?.id).toBe("app-repo");
  expect(registry.resolve("app-old", t.app)).toBeUndefined();
});

test("G, H: symlink-derived nesting never cycles, and a root swapped for a symlink is not scanned", () => {
  const t = realTree();
  symlinkSync("../Linker", join(t.app, "up"));
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  const parent = (root: string) => registry.list().find((entry) => entry.root === root)?.parent;
  expect([parent(t.app), parent(t.linker)].filter((id) => id !== null)).toHaveLength(1);
  expect(registry.setParent("machine-old", "machine-api")).toBe(false);

  const real = `${t.app}-real`;
  renameSync(t.app, real);
  symlinkSync(real, t.app);
  registry.regenerateMap("app-repo");
  expect(registry.list(true).find(({ root }) => root === t.app)?.fileMap).toEqual([]);
});

test("I, J: two T3 projects on one folder bind nowhere in both views, and an unchanged registry is served from cache", () => {
  const t = realTree();
  t.t3.run("INSERT INTO projection_projects VALUES ('second', ?, NULL, NULL, NULL)", [t.app.toUpperCase()]);
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  const first = registry.list();
  expect(first.find(({ root }) => root === t.app)).toMatchObject({ t3ProjectId: null, t3Status: "ambiguous" });
  expect(bindRoots([t.app], t.t3Path, t.home).get(t.app)?.status).toBe("unverified");
  expect(registry.list()).toBe(first);
  expect(registry.removeRoot(t.app)).toBe(false);
  t.t3.run("DELETE FROM projection_projects WHERE project_id = 'second'");
  expect(registry.list().find(({ root }) => root === t.app)).toMatchObject({ t3ProjectId: `t3:${t.app}`, t3Status: "verified" });
});

test("C1/C3/C4/C5/C6/C7: Round 2 structural invariants", () => {
  const t = realTree();
  // C7: previewCatalog computes catalog in memory with zero SQL writes.
  const previewRegistry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  const preview = previewRegistry.previewCatalog();
  expect(preview.some(({ route }) => route.id === "personal")).toBe(true);
  expect(preview.some(({ route }) => route.id === "app-repo")).toBe(true);
  expect(t.db.query("SELECT * FROM project_registry").all()).toEqual([]);
  expect(t.db.query("SELECT * FROM project_alias").all()).toEqual([]);
  expect(getKv(t.db, "project_registry.seeded")).toBeNull();

  // C4: invalid legacy routed_project_id stays in alias only; resolve deduplicates multi-move aliases.
  file(t.db, 10, "Bad Legacy ID!", t.app);
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  expect(registry.list().find(({ root }) => root === t.app)?.id).toBe("app-repo");
  expect(registry.resolve("Bad Legacy ID!", t.app)).toMatchObject({ route: { id: "app-repo" }, root: t.app });
  expect(registry.resolve("personal", "~/Privat/Personal/")).toMatchObject({ route: { id: "personal" }, root: t.personal });

  // C1: removeRoot matches lexically only and never follows a symlink to delete another project.
  const decoy = join(t.home, "Privat", "decoy-link");
  symlinkSync(t.notes, decoy);
  expect(registry.addToWishes("Notes", t.notes)).toBe("ok");
  expect(registry.removeRoot(decoy)).toBe(false);
  expect(registry.list(true).some(({ root }) => root === t.notes)).toBe(true);

  // C5: file_map_json IS NULL self-heals on next refresh; regenerateMap does not re-seed cleared parent_override.
  expect(registry.setParent("app-repo", null)).toBe(true);
  registry.regenerateMap("linker");
  expect(registry.list(true).find(({ id }) => id === "app-repo")?.parentOverride).toBeNull();
  t.db.run("UPDATE project_registry SET file_map_json = NULL WHERE id = 'personal'");
  expect(registry.list(true).find(({ id }) => id === "personal")?.fileMap.length).toBeGreaterThan(0);

  // C3: unreadable T3 DB keeps orphaned T3 projects non-removable.
  expect(decide({ ...base, t3Readable: false }, { kind: "unwish", id: "c" })).toMatchObject({ ok: false, code: "unknown" });

  // C6: clearing parentOverride into a cycle gets a clean message; move and delete break parent cycles.
  const cyclicClear: RegistryState = {
    allowed: ["/r"],
    members: [member("p", "/r/p", { parentOverride: "q" }), member("q", "/r/p/q", { parentOverride: "x" }), member("x", "/r/x")],
    aliases: [],
  };
  const clearRefusal = decide(cyclicClear, { kind: "parent", id: "q", parent: null });
  expect(clearRefusal).toMatchObject({ ok: false, code: "cycle" });
  if (!clearRefusal.ok) expect(clearRefusal.reason).not.toContain('"null"');

  const moveState: RegistryState = {
    allowed: ["/r"],
    members: [member("a", "/r/a", { origin: "route", parentOverride: "b" }), member("b", "/r/b", { origin: "route" })],
    aliases: [],
  };
  const moveDecision = decide(moveState, { kind: "route", id: "b", root: "/r/a/sub", known: true });
  expect(moveDecision).toMatchObject({ ok: true });
  if (moveDecision.ok) expect(moveDecision.ops).toContainEqual({ op: "parent", id: "a", parent: null });

  const deleteState: RegistryState = {
    allowed: ["/r"],
    members: [
      member("p", "/r/p", { parentOverride: "q" }),
      member("q", "/r/p/q", { parentOverride: "x" }),
      member("x", "/r/x", { origin: "route" }),
    ],
    aliases: [],
  };
  const deleteDecision = decide(deleteState, { kind: "unroute", id: "x" });
  expect(deleteDecision).toMatchObject({ ok: true });
  if (deleteDecision.ok) expect(deleteDecision.ops).toContainEqual({ op: "parent", id: "p", parent: null });
});

test("Round 3 fixes: allowEqual, pre-unroute T3 bind, Wishes visibility, routeFor exact-case, lexical resolve, batch cycles", () => {
  // 1. allowEqual: false for non-route origins; route allowed on configured root; unroute deletes root-equal route.
  expect(decide(base, { kind: "register", root: "/r", origin: "manual" })).toMatchObject({ ok: false, code: "outside" });
  expect(decide(base, { kind: "register", root: "/r", origin: "t3" })).toMatchObject({ ok: false, code: "outside" });
  expect(decide(base, { kind: "route", id: "root-proj", root: "/r", known: false })).toMatchObject({ ok: true, id: "root-proj" });
  const rootOwned: RegistryState = {
    ...base,
    members: [...base.members, member("root-proj", "/r", { origin: "route", t3Status: "verified", wishes: true })],
  };
  expect(decide(rootOwned, { kind: "register", root: "/r", origin: "manual", wishes: true })).toMatchObject({ ok: false, code: "exists" });
  const rootNoWishes: RegistryState = {
    ...base,
    members: [...base.members, member("root-proj", "/r", { origin: "route" })],
  };
  expect(decide(rootNoWishes, { kind: "register", root: "/r", origin: "manual", wishes: true })).toMatchObject({
    ok: true,
    id: "root-proj",
    ops: [{ op: "wishes", id: "root-proj", on: true }],
  });
  expect(decide(rootOwned, { kind: "unroute", id: "root-proj" })).toMatchObject({
    ok: true,
    id: "root-proj",
    ops: [{ op: "delete", id: "root-proj" }],
  });

  const t = realTree();
  const privatRoot = join(t.home, "Privat");
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  expect(registry.addToWishes("Root", privatRoot)).toBe("invalid_root");
  expect(registry.admits(privatRoot)).toBe(false);

  // 2. sync() binds live T3 snapshot before unroute, preserving frozen ID; unreadable T3 preserves row; previewCatalog matches.
  const solo = join(t.home, "Privat", "solo");
  mkdirSync(solo, { recursive: true });
  const [personal] = t.settings.routes.routes;
  if (!personal) throw new Error("Expected personal route");
  const withSolo = [...t.settings.routes.routes, { ...personal, id: "solo-frozen", name: "Solo", root_path: solo }];
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: withSolo } };
  expect(registry.list(true).find(({ id }) => id === "solo-frozen")).toMatchObject({ origin: "route", t3Status: "missing" });
  t.t3.run("INSERT INTO projection_projects VALUES ('t3:solo', ?, NULL, NULL, NULL)", [solo]);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: [personal] } };
  const previewBeforeSync = registry.previewCatalog();
  expect(previewBeforeSync.find(({ route }) => route.id === "solo-frozen")).toMatchObject({ root: solo, source: "discovered" });
  expect(registry.list(true).find(({ id }) => id === "solo-frozen")).toMatchObject({ origin: "t3", t3Status: "verified" });

  // Unreadable T3 preserves an unrouted project as origin 't3' instead of deleting it.
  expect(decide({ ...base, t3Readable: false }, { kind: "unroute", id: "a" })).toMatchObject({
    ok: true,
    id: "a",
    ops: [{ op: "origin", id: "a", origin: "t3" }],
  });

  // 3. Wishes manualProjects hides orphaned T3 when !t3Readable, keeps empty plain .chat-wishes/ dir visible and removable, ignores symlinked .chat-wishes.
  const emptyOrphan = join(t.home, "Privat", "empty-orphan");
  mkdirSync(join(emptyOrphan, ".chat-wishes"), { recursive: true });
  const linkOrphan = join(t.home, "Privat", "link-orphan");
  const linkTarget = join(t.home, "Privat", "wishes-target");
  mkdirSync(linkOrphan, { recursive: true });
  mkdirSync(linkTarget, { recursive: true });
  symlinkSync(linkTarget, join(linkOrphan, ".chat-wishes"));
  t.t3.run("INSERT INTO projection_projects VALUES ('t3:empty-orphan', ?, NULL, NULL, NULL)", [emptyOrphan]);
  t.t3.run("INSERT INTO projection_projects VALUES ('t3:link-orphan', ?, NULL, NULL, NULL)", [linkOrphan]);
  registry.list(true);
  t.t3.run("DELETE FROM projection_projects WHERE project_id IN ('t3:empty-orphan', 't3:link-orphan')");
  expect(registry.addToWishes("Notes", t.notes)).toBe("ok");
  const manual = createManualProjects(registry);
  expect(manual.list().map(({ root }) => root)).toContain(emptyOrphan);
  expect(manual.list().map(({ root }) => root)).not.toContain(linkOrphan);
  const corruptDb = join(t.home, "corrupt-t3.db");
  writeFileSync(corruptDb, "not a sqlite db");
  const unreadableSettings = loadValidated(
    { version: 1, roots: { privat: privatRoot, projects: join(t.home, "Projects") }, threads: { t3_state_db: corruptDb } },
    t.settings.routes,
    t.home,
  );
  const prevSettings = t.settings;
  t.settings = unreadableSettings;
  expect(registry.t3Readable()).toBe(false);
  expect(manual.list().map(({ root }) => root)).not.toContain(emptyOrphan);
  expect(manual.list().map(({ root }) => root)).toContain(t.notes);
  t.settings = prevSettings;
  expect(registry.t3Readable()).toBe(true);
  expect(manual.remove(emptyOrphan)).toBe(true);
  expect(manual.list().map(({ root }) => root)).not.toContain(emptyOrphan);

  // 5. routeFor() uses stored entry.root when YAML root_path does not canonicalize exact-case to entry.root.
  const caseSettings = loadValidated(
    { version: 1, roots: { privat: privatRoot, projects: join(t.home, "Projects") } },
    { version: 1, routes: [{ id: "personal", name: "Personal", root_path: join(t.home, "Privat", "personal") }] },
    t.home,
  );
  const exactEntry = { id: "personal", name: "Personal", root: t.personal, origin: "route" as const };
  expect(routeFor(exactEntry, caseSettings, t.home)?.root_path).toBe(caseSettings.routes.routes[0]?.root_path);
  const wrongCaseEntry = { id: "personal", name: "Personal", root: join(t.home, "Privat", "PERSONAL"), origin: "route" as const };
  expect(routeFor(wrongCaseEntry, caseSettings, t.home)?.root_path).toBe(wrongCaseEntry.root);

  // 6. resolve(id, root) prefers exact lexical (id, root) alias over symlinked direct match.
  const origDir = join(t.home, "Privat", "orig-project");
  const movedOrigDir = join(t.home, "Privat", "orig-moved");
  mkdirSync(origDir, { recursive: true });
  mkdirSync(movedOrigDir, { recursive: true });
  const routeRoutes = [
    ...t.settings.routes.routes,
    { ...personal, id: "orig-project", name: "Orig", root_path: origDir },
  ];
  registry.applyRoutes(t.settings.routes.routes, routeRoutes);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: routeRoutes } };
  const movedRoutes = routeRoutes.map((r) => r.id === "orig-project" ? { ...r, root_path: movedOrigDir } : r);
  registry.applyRoutes(routeRoutes, movedRoutes);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: movedRoutes } };
  t.db.run("INSERT OR IGNORE INTO project_alias (id, root, root_key, project_id) VALUES ('personal', ?, ?, 'orig-project')",
    [origDir, origDir.toLowerCase()]);
  rmSync(origDir, { recursive: true, force: true });
  symlinkSync(t.personal, origDir);
  expect(registry.resolve("personal", origDir, true)).toMatchObject({ route: { id: "orig-project" }, root: movedOrigDir });

  // 7. planRoutes() repairs parent cycles against final batch state regardless of array order.
  const batchState: RegistryState = {
    allowed: ["/r"],
    members: [
      member("a", "/r/a", { origin: "route", parentOverride: "b" }),
      member("b", "/r/b", { origin: "route" }),
    ],
    aliases: [],
  };
  const prevBatch = [{ id: "a", root: "/r/a" }, { id: "b", root: "/r/b" }];
  const planBA = planRoutes(batchState, prevBatch, [{ id: "b", root: "/r/a/sub" }, { id: "a", root: "/r/a2" }]);
  expect(planBA.conflict).toBeNull();
  expect(planBA.ops.some((op) => op.op === "parent")).toBe(false);
  const planAB = planRoutes(batchState, prevBatch, [{ id: "a", root: "/r/a2" }, { id: "b", root: "/r/a/sub" }]);
  expect(planAB.conflict).toBeNull();
  expect(planAB.ops.some((op) => op.op === "parent")).toBe(false);
  const planStillCyclic = planRoutes(batchState, prevBatch, [{ id: "a", root: "/r/a" }, { id: "b", root: "/r/a/sub" }]);
  expect(planStillCyclic.conflict).toBeNull();
  expect(planStillCyclic.ops).toContainEqual({ op: "parent", id: "a", parent: null });
});

test("Round 4 fixes: case-only move, route journal crash recovery, t3Stamp ENOTDIR, Wishes outage/ambiguous/orphan, todo_target, updateRoutes unlink rollback", async () => {
  // 1. Case-only route move updates entry.root for the same route ID without self-alias.
  const caseState: RegistryState = {
    allowed: ["/r"],
    members: [member("a", "/r/Alpha", { origin: "route" })],
    aliases: [],
  };
  const casePlan = planRoutes(caseState, [{ id: "a", root: "/r/Alpha" }], [{ id: "a", root: "/r/alpha" }]);
  expect(casePlan.conflict).toBeNull();
  expect(casePlan.ops).toEqual([{ op: "move", id: "a", from: "/r/Alpha", root: "/r/alpha" }]);

  const t = realTree();
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  registry.list();
  const [personal] = t.settings.routes.routes;
  if (!personal) throw new Error("Expected personal route");
  // Execute the case-only move directly via applyRoutes against a synthetic mixed-case root in SQLite.
  const mixedRoot = join(t.home, "Privat", "MixedCase");
  const lowerRoot = join(t.home, "Privat", "mixedcase");
  mkdirSync(mixedRoot, { recursive: true });
  const withMixed = [...t.settings.routes.routes, { ...personal, id: "mixed", name: "Mixed", root_path: mixedRoot }];
  registry.applyRoutes(t.settings.routes.routes, withMixed);
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: withMixed } };
  expect(registry.list(true).find(({ id }) => id === "mixed")?.root).toBe(mixedRoot);
  // Simulate a case-only move by changing the stored casing and applying the route at mixedRoot.
  t.db.run("UPDATE project_registry SET root = ? WHERE id = 'mixed'", [lowerRoot]);
  const caseReapply = registry.list(true).find(({ id }) => id === "mixed");
  expect(caseReapply?.root).toBe(lowerRoot);
  const backToMixed = withMixed.map((r) => r.id === "mixed" ? { ...r, root_path: mixedRoot } : r);
  registry.applyRoutes(withMixed, backToMixed);
  expect(registry.list(true).find(({ id }) => id === "mixed")?.root).toBe(mixedRoot);
  expect(t.db.query<{ id: string }, []>("SELECT id FROM project_alias WHERE id = 'mixed'").all()).toEqual([]);

  // 2. Crash recovery: pending_routes with matching hash replays move + alias and clears journal; mismatched hash clears without replay.
  const movedDest = join(t.home, "Privat", "PersonalMoved");
  mkdirSync(movedDest, { recursive: true });
  const movedRoutes = withMixed.map((r) => r.id === "personal" ? { ...r, root_path: movedDest } : r);
  const movedSettings = { ...t.settings, routes: { ...t.settings.routes, routes: movedRoutes } };
  registry.stageRoutes(withMixed, movedRoutes, movedSettings);
  expect(getKv(t.db, "project_registry.pending_routes")).not.toBeNull();
  // Reopen registry with new routes.yaml (movedSettings) while SQLite still has the old personal root.
  t.settings = movedSettings;
  const previewAfterCrash = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home }).previewCatalog();
  expect(previewAfterCrash.find(({ route }) => route.id === "personal")?.root).toBe(movedDest);
  expect(getKv(t.db, "project_registry.pending_routes")).not.toBeNull();
  const recovered = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  expect(recovered.list().find(({ id }) => id === "personal")?.root).toBe(movedDest);
  expect(recovered.resolve("personal", t.personal)).toMatchObject({ root: movedDest, route: { id: "personal" } });
  expect(getKv(t.db, "project_registry.pending_routes")).toBeNull();

  // Mismatched hash clears stale journal without replaying.
  setKv(t.db, "project_registry.pending_routes", JSON.stringify({
    routesHash: routesHash({ version: 1, routes: [] }),
    ops: [{ op: "delete", id: "personal" }],
  }));
  expect(recovered.list(true).some(({ id }) => id === "personal")).toBe(true);
  expect(getKv(t.db, "project_registry.pending_routes")).toBeNull();

  // 3. t3_state_db set to /dev/null/state.sqlite (ENOTDIR) does not throw in registry.list().
  const enotdirSettings = loadValidated(
    { version: 1, roots: { privat: join(t.home, "Privat"), projects: join(t.home, "Projects") }, threads: { t3_state_db: "/dev/null/state.sqlite" } },
    t.settings.routes,
    t.home,
  );
  const prevSettings = t.settings;
  t.settings = enotdirSettings;
  expect(() => recovered.list(true)).not.toThrow();
  expect(recovered.t3Readable()).toBe(false);
  t.settings = prevSettings;
  expect(recovered.t3Readable()).toBe(true);

  // 4. Ambiguous + wishes is never exposed as manual or removable; outage hides non-manual/T3-backed; orphaned t3+wishes deletes in one step.
  const ambWishesState: RegistryState = {
    allowed: ["/r"],
    t3Readable: true,
    members: [
      member("amb-w", "/r/amb-w", { origin: "manual", t3Status: "ambiguous", wishes: true }),
      member("t3-orphan-w", "/r/t3-orphan-w", { origin: "t3", t3Status: "missing", wishes: true }),
      member("m-ver-w", "/r/m-ver-w", { origin: "manual", t3Status: "verified", wishes: true }),
      member("m-pure", "/r/m-pure", { origin: "manual", t3Status: "missing", wishes: true }),
    ],
    aliases: [],
  };
  expect(decide(ambWishesState, { kind: "unwish", id: "amb-w" })).toMatchObject({ ok: false, code: "unknown" });
  expect(decide({ ...ambWishesState, t3Readable: false }, { kind: "unwish", id: "amb-w" })).toMatchObject({ ok: false, code: "unknown" });
  expect(decide({ ...ambWishesState, t3Readable: false }, { kind: "unwish", id: "m-ver-w" })).toMatchObject({ ok: false, code: "unknown" });
  expect(decide({ ...ambWishesState, t3Readable: false }, { kind: "unwish", id: "t3-orphan-w" })).toMatchObject({ ok: false, code: "unknown" });
  expect(decide({ ...ambWishesState, t3Readable: false }, { kind: "unwish", id: "m-pure" })).toMatchObject({ ok: true, ops: [{ op: "delete", id: "m-pure" }] });
  expect(decide(ambWishesState, { kind: "unwish", id: "t3-orphan-w" })).toMatchObject({ ok: true, ops: [{ op: "delete", id: "t3-orphan-w" }] });

  // Verify createManualProjects() hides ambiguous+wishes both online and during outage.
  t.t3.run("INSERT INTO projection_projects VALUES ('second-app', ?, NULL, NULL, NULL)", [t.app.toUpperCase()]);
  t.db.run("UPDATE project_registry SET wishes = 1 WHERE id = 'app-repo'");
  expect(recovered.list(true).find(({ id }) => id === "app-repo")).toMatchObject({ t3Status: "ambiguous", wishes: true });
  const manual = createManualProjects(recovered);
  expect(manual.list().map(({ root }) => root)).not.toContain(t.app);
  expect(manual.remove(t.app)).toBe(false);
  t.settings = enotdirSettings;
  expect(manual.list().map(({ root }) => root)).not.toContain(t.app);
  expect(manual.remove(t.app)).toBe(false);
  t.settings = prevSettings;

  // 6. updateRoutes rollback when routes.yaml did not previously exist unlinks the newly written file on beforePublish failure.
  const cfgRoot = realpathSync(mkdtempSync(join(tmpdir(), "pa-settings-rb-")));
  cleanups.push(() => rmSync(cfgRoot, { recursive: true, force: true }));
  const configDir = join(cfgRoot, "config");
  const stateDir = join(cfgRoot, "state");
  const store = loadSettings({ configDir, stateDir, homeDir: cfgRoot });
  const routesFile = join(configDir, "routes.yaml");
  rmSync(routesFile, { force: true });
  await store.reload();
  expect(existsSync(routesFile)).toBe(false);
  await expect(store.updateRoutes(
    (validate) => validate({ version: 1, routes: [{ id: "tmp", name: "Tmp", root_path: join(cfgRoot, "Privat", "Tmp") }] }),
    false,
    () => { throw new Error("boom"); },
  )).rejects.toThrow("boom");
  expect(existsSync(routesFile)).toBe(false);
});

test("Round 5 fixes: failed YAML rollback keeps journal, case-only move keeps T3 binding, applyRoutes settles T3 before scan, unified wishesEligible", async () => {
  // 1. Failed YAML rollback preserves pending_routes in kv_state so reopening replays the move.
  const cfgRoot = realpathSync(mkdtempSync(join(tmpdir(), "pa-r5-rb-")));
  cleanups.push(() => {
    try { chmodSync(join(cfgRoot, "config"), 0o700); } catch { /* ignore */ }
    rmSync(cfgRoot, { recursive: true, force: true });
  });
  const configDir = join(cfgRoot, "config");
  const stateDir = join(cfgRoot, "state");
  const alphaDir = join(cfgRoot, "Privat", "Alpha");
  const betaDir = join(cfgRoot, "Privat", "Beta");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  const store = loadSettings({ configDir, stateDir, homeDir: cfgRoot });
  await store.updateConfig({ version: 1, roots: { privat: join(cfgRoot, "Privat"), projects: join(cfgRoot, "Projects") } });
  await store.updateRoutes((validate) => validate({ version: 1, routes: [{ id: "alpha", name: "Alpha", root_path: alphaDir }] }));
  const rbDb = openState(stateDir);
  cleanups.push(() => rbDb.close());
  const rbReg = createProjectRegistry({ db: rbDb, settings: () => store.get(), homeDir: cfgRoot });
  expect(rbReg.list().find(({ id }) => id === "alpha")?.root).toBe(alphaDir);

  try {
    await expect(store.updateRoutes(
      (validate) => validate({ version: 1, routes: [{ id: "alpha", name: "Alpha", root_path: betaDir }] }),
      false,
      () => {
        chmodSync(configDir, 0o500);
        throw new Error("beforePublish boom");
      },
      {
        beforeWrite: (next, previous) => rbReg.stageRoutes(previous.routes.routes, next.routes.routes, next),
        onRollback: () => rbReg.clearPendingRoutes(),
      },
    )).rejects.toThrow("beforePublish boom");
  } finally {
    chmodSync(configDir, 0o700);
  }
  expect(getKv(rbDb, "project_registry.pending_routes")).not.toBeNull();
  // Live store reflects on-disk routes.yaml and live registry replays pending_routes without wiping it.
  expect((await store.reload()).routes.routes.find(({ id }) => id === "alpha")?.root_path).toBe(betaDir);
  expect(rbReg.list(true).find(({ id }) => id === "alpha")?.root).toBe(betaDir);
  expect(rbReg.resolve("alpha", alphaDir)).toMatchObject({ root: betaDir, route: { id: "alpha" } });
  expect(getKv(rbDb, "project_registry.pending_routes")).toBeNull();
  const reopenedSettings = loadSettings({ configDir, stateDir, homeDir: cfgRoot });
  const reopenedReg = createProjectRegistry({ db: rbDb, settings: () => reopenedSettings.get(), homeDir: cfgRoot });
  expect(reopenedReg.list().find(({ id }) => id === "alpha")?.root).toBe(betaDir);

  // 2. Case-only move preserves t3Status and t3ProjectId both in step() and during a T3 outage.
  const stepState: RegistryState = {
    allowed: ["/r"],
    members: [member("a", "/r/Alpha", { origin: "route", t3Status: "verified" })],
    aliases: [],
  };
  expect(step(stepState, { op: "move", id: "a", from: "/r/Alpha", root: "/r/alpha" }).members[0]?.t3Status).toBe("verified");
  expect(step(stepState, { op: "move", id: "a", from: "/r/Alpha", root: "/r/Beta" }).members[0]?.t3Status).toBe("missing");

  const t = realTree();
  const registry = createProjectRegistry({ db: t.db, settings: () => t.settings, homeDir: t.home });
  const [personal] = t.settings.routes.routes;
  if (!personal) throw new Error("Expected personal route");
  const caseDir = join(t.home, "Privat", "CaseT3");
  const caseLower = join(t.home, "Privat", "caset3");
  mkdirSync(caseDir, { recursive: true });
  t.t3.run("INSERT INTO projection_projects VALUES ('t3:case-t3', ?, NULL, NULL, NULL)", [caseDir]);
  const withCase = [...t.settings.routes.routes, { ...personal, id: "case-t3", name: "CaseT3", root_path: caseDir }];
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: withCase } };
  expect(registry.list(true).find(({ id }) => id === "case-t3")).toMatchObject({ root: caseDir, t3Status: "verified", t3ProjectId: "t3:case-t3" });

  // Switch to an unreadable T3 DB and run a case-only move.
  const outageFor = (routes: typeof t.settings.routes) => loadValidated(
    { version: 1, roots: { privat: join(t.home, "Privat"), projects: join(t.home, "Projects") }, threads: { t3_state_db: "/dev/null/state.sqlite" } },
    routes,
    t.home,
  );
  const onlineSettings = t.settings;
  t.settings = outageFor(t.settings.routes);
  expect(registry.t3Readable()).toBe(false);
  t.db.run("UPDATE project_registry SET root = ? WHERE id = 'case-t3'", [caseLower]);
  registry.applyRoutes(withCase, withCase, t.settings);
  expect(registry.list(true).find(({ id }) => id === "case-t3")).toMatchObject({ root: caseDir, t3Status: "verified", t3ProjectId: "t3:case-t3" });
  t.settings = onlineSettings;

  // 3. Moving a route from Parent/Child (a T3 project with .todos/README.md) to Parent settles Child before scanning Parent.
  const moveParent = join(t.home, "Privat", "MoveParent");
  const moveChild = join(moveParent, "MoveChild");
  mkdirSync(join(moveChild, ".todos"), { recursive: true });
  writeFileSync(join(moveChild, ".todos", "README.md"), "- [ ] child task\n");
  t.t3.run("INSERT INTO projection_projects VALUES ('t3:move-child', ?, NULL, NULL, NULL)", [moveChild]);
  const atChildRoutes = [...t.settings.routes.routes, { ...personal, id: "mover", name: "Mover", root_path: moveChild }];
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: atChildRoutes } };
  expect(registry.list(true).find(({ id }) => id === "mover")?.root).toBe(moveChild);

  const atParentRoutes = atChildRoutes.map((r) => r.id === "mover" ? { ...r, root_path: moveParent } : r);
  const atParentSettings = { ...t.settings, routes: { ...t.settings.routes, routes: atParentRoutes } };
  registry.applyRoutes(atChildRoutes, atParentRoutes, atParentSettings);
  t.settings = atParentSettings;
  const afterMove = registry.list();
  const parentEntry = afterMove.find(({ id }) => id === "mover");
  const childEntry = afterMove.find(({ root }) => root === moveChild);
  expect(parentEntry?.root).toBe(moveParent);
  expect(childEntry).toMatchObject({ origin: "t3", t3Status: "verified", t3ProjectId: "t3:move-child" });
  expect(childEntry?.fileMap).toContainEqual({ kind: "todo_target", path: ".todos/README.md" });
  expect(parentEntry?.fileMap.some(({ path }) => path.includes("MoveChild"))).toBe(false);

  // 3b. Moving a route from OutageParent/OutageChild to OutageParent during a T3 outage defers map scan until T3 recovers.
  const outParent = join(t.home, "Privat", "OutageParent");
  const outChild = join(outParent, "OutageChild");
  mkdirSync(join(outChild, ".todos"), { recursive: true });
  writeFileSync(join(outChild, ".todos", "README.md"), "- [ ] outage child task\n");
  t.t3.run("INSERT INTO projection_projects VALUES ('t3:outage-child', ?, NULL, NULL, NULL)", [outChild]);
  const outChildRoutes = [...t.settings.routes.routes, { ...personal, id: "outage-mover", name: "OutageMover", root_path: outChild }];
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: outChildRoutes } };
  expect(registry.list(true).find(({ id }) => id === "outage-mover")?.root).toBe(outChild);

  const outParentRoutes = outChildRoutes.map((r) => r.id === "outage-mover" ? { ...r, root_path: outParent } : r);
  const outOnlineSettings = { ...t.settings, routes: { ...t.settings.routes, routes: outParentRoutes } };
  const outOfflineSettings = outageFor(outOnlineSettings.routes);
  t.settings = outOfflineSettings;
  registry.applyRoutes(outChildRoutes, outParentRoutes, outOfflineSettings);
  expect(registry.list(true).find(({ id }) => id === "outage-mover")?.fileMap).toEqual([]);
  t.settings = outOnlineSettings;
  const recovered = registry.list(true);
  const recoveredParent = recovered.find(({ id }) => id === "outage-mover");
  const recoveredChild = recovered.find(({ root }) => root === outChild);
  expect(recoveredChild).toMatchObject({ origin: "t3", t3Status: "verified", t3ProjectId: "t3:outage-child" });
  expect(recoveredChild?.fileMap).toContainEqual({ kind: "todo_target", path: ".todos/README.md" });
  expect(recoveredParent?.fileMap.some(({ path }) => path.includes("OutageChild"))).toBe(false);

  // 3c. Moving the sole T3-bound route from Parent/Child to Parent during an outage via stageRoutes+applyRoutes still defers map scan.
  const soloRoot = realpathSync(mkdtempSync(join(tmpdir(), "pa-r7-solo-")));
  cleanups.push(() => rmSync(soloRoot, { recursive: true, force: true }));
  const soloParent = join(soloRoot, "Privat", "SoloParent");
  const soloChild = join(soloParent, "SoloChild");
  mkdirSync(join(soloChild, ".todos"), { recursive: true });
  writeFileSync(join(soloChild, ".todos", "README.md"), "- [ ] solo child task\n");
  const soloT3Path = join(soloRoot, "t3.sqlite");
  const soloT3 = new Database(soloT3Path);
  soloT3.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, title TEXT, archived_at TEXT, deleted_at TEXT)");
  soloT3.run("INSERT INTO projection_projects VALUES ('t3:solo-child', ?, NULL, NULL, NULL)", [soloChild]);
  cleanups.push(() => soloT3.close());
  mkdirSync(join(soloRoot, "state"), { recursive: true });
  const soloDb = openState(join(soloRoot, "state"));
  cleanups.push(() => soloDb.close());
  const soloBase = loadSettings({ configDir: join(soloRoot, "cfg"), stateDir: join(soloRoot, "state"), homeDir: soloRoot }).get();
  const soloRoute = { ...personal, id: "solo", name: "Solo", root_path: soloChild };
  let soloSettings = {
    ...soloBase,
    config: { ...soloBase.config, roots: { privat: join(soloRoot, "Privat"), projects: join(soloRoot, "Projects"), extra: [] }, threads: { ...soloBase.config.threads, t3_state_db: soloT3Path } },
    routes: { version: 1 as const, routes: [soloRoute] },
  };
  const soloReg = createProjectRegistry({ db: soloDb, settings: () => soloSettings, homeDir: soloRoot });
  expect(soloReg.list()).toHaveLength(1);
  expect(soloReg.list()[0]).toMatchObject({ id: "solo", root: soloChild, t3Status: "verified" });
  const soloMovedRoutes = [{ ...soloRoute, root_path: soloParent }];
  const soloOnlineMoved = { ...soloSettings, routes: { version: 1 as const, routes: soloMovedRoutes } };
  const soloOfflineMoved = { ...soloOnlineMoved, config: { ...soloOnlineMoved.config, threads: { ...soloOnlineMoved.config.threads, t3_state_db: "/dev/null/state.sqlite" } } };
  soloSettings = soloOfflineMoved;
  soloReg.stageRoutes([soloRoute], soloMovedRoutes, soloOfflineMoved);
  soloReg.applyRoutes([soloRoute], soloMovedRoutes, soloOfflineMoved);
  expect(soloReg.list(true).find(({ id }) => id === "solo")?.fileMap).toEqual([]);
  soloSettings = soloOnlineMoved;
  const soloRecovered = soloReg.list(true);
  expect(soloRecovered.find(({ root }) => root === soloChild)?.fileMap).toContainEqual({ kind: "todo_target", path: ".todos/README.md" });
  expect(soloRecovered.find(({ id }) => id === "solo")?.fileMap.some(({ path }) => path.includes("SoloChild"))).toBe(false);

  // 3d. Cold startup during a T3 outage prunes child paths from the parent's stored map once T3 recovers and registers the child.
  const coldRoot = realpathSync(mkdtempSync(join(tmpdir(), "pa-r8-cold-")));
  cleanups.push(() => rmSync(coldRoot, { recursive: true, force: true }));
  const coldParent = join(coldRoot, "Privat", "ColdParent");
  const coldChild = join(coldParent, "ColdChild");
  mkdirSync(join(coldChild, ".todos"), { recursive: true });
  writeFileSync(join(coldChild, ".todos", "README.md"), "- [ ] cold child task\n");
  const coldT3Path = join(coldRoot, "t3.sqlite");
  const coldT3 = new Database(coldT3Path);
  coldT3.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, title TEXT, archived_at TEXT, deleted_at TEXT)");
  coldT3.run("INSERT INTO projection_projects VALUES ('t3:cold-child', ?, NULL, NULL, NULL)", [coldChild]);
  cleanups.push(() => coldT3.close());
  mkdirSync(join(coldRoot, "state"), { recursive: true });
  const coldDb = openState(join(coldRoot, "state"));
  cleanups.push(() => coldDb.close());
  const coldBase = loadSettings({ configDir: join(coldRoot, "cfg"), stateDir: join(coldRoot, "state"), homeDir: coldRoot }).get();
  const coldRoute = { ...personal, id: "cold-parent", name: "ColdParent", root_path: coldParent, todos_path: "ColdChild/.todos/README.md" };
  const coldOnline = {
    ...coldBase,
    config: { ...coldBase.config, roots: { privat: join(coldRoot, "Privat"), projects: join(coldRoot, "Projects"), extra: [] }, threads: { ...coldBase.config.threads, t3_state_db: coldT3Path } },
    routes: { version: 1 as const, routes: [coldRoute] },
  };
  let coldSettings = { ...coldOnline, config: { ...coldOnline.config, threads: { ...coldOnline.config.threads, t3_state_db: "/dev/null/state.sqlite" } } };
  const coldReg = createProjectRegistry({ db: coldDb, settings: () => coldSettings, homeDir: coldRoot });
  expect(coldReg.list().find(({ id }) => id === "cold-parent")?.fileMap).toContainEqual({ kind: "todos", path: "ColdChild/.todos/README.md" });
  coldSettings = coldOnline;
  const coldRecovered = coldReg.list(true);
  expect(coldRecovered.find(({ root }) => root === coldChild)?.fileMap).toContainEqual({ kind: "todo_target", path: ".todos/README.md" });
  const coldParentMap = coldRecovered.find(({ id }) => id === "cold-parent")?.fileMap ?? [];
  expect(coldParentMap).toContainEqual({ kind: "todo_target", path: "ColdChild/.todos/README.md" });
  expect(coldParentMap.some(({ kind, path }) => kind === "todos" && path.includes("ColdChild"))).toBe(false);

  // 4. Unified wishesEligible across addToWishes, createManualProjects().list(), and removeRoot.
  expect(wishesEligible({ origin: "route", t3Status: "missing" }, false)).toBe(true);
  expect(wishesEligible({ origin: "manual", t3Status: "missing" }, false)).toBe(true);
  expect(wishesEligible({ origin: "t3", t3Status: "missing" }, false)).toBe(false);
  expect(wishesEligible({ origin: "route", t3Status: "verified" }, false)).toBe(false);
  expect(wishesEligible({ origin: "manual", t3Status: "ambiguous" }, true)).toBe(false);

  const routeNoT3 = join(t.home, "Privat", "RouteNoT3");
  mkdirSync(routeNoT3, { recursive: true });
  const withRouteNoT3 = [...t.settings.routes.routes, { ...personal, id: "route-no-t3", name: "RouteNoT3", root_path: routeNoT3 }];
  t.settings = { ...t.settings, routes: { ...t.settings.routes, routes: withRouteNoT3 } };
  expect(registry.list(true).find(({ id }) => id === "route-no-t3")).toMatchObject({ origin: "route", t3Status: "missing", wishes: false });

  // Ambiguous project (wishes = 0 initially) is refused by addToWishes without mutating wishes.
  t.t3.run("INSERT INTO projection_projects VALUES ('dup-app', ?, NULL, NULL, NULL)", [t.app.toUpperCase()]);
  expect(registry.list(true).find(({ id }) => id === "app-repo")).toMatchObject({ t3Status: "ambiguous", wishes: false });
  const manual = createManualProjects(registry);
  expect(registry.addToWishes("App", t.app)).toBe("invalid_root");
  expect(registry.list(true).find(({ id }) => id === "app-repo")?.wishes).toBe(false);
  expect(manual.list().map(({ root }) => root)).not.toContain(t.app);
  expect(manual.remove(t.app)).toBe(false);

  // During T3 outage: route+missing can be added, listed, and removed in Wishes; verified/t3-origin are refused by addToWishes.
  const preOutage = t.settings;
  t.settings = outageFor(t.settings.routes);
  expect(registry.t3Readable()).toBe(false);
  expect(registry.addToWishes("RouteNoT3", routeNoT3)).toBe("ok");
  expect(manual.list().map(({ root }) => root)).toContain(routeNoT3);
  expect(manual.remove(routeNoT3)).toBe(true);
  expect(manual.list().map(({ root }) => root)).not.toContain(routeNoT3);
  expect(registry.list(true).find(({ id }) => id === "route-no-t3")).toMatchObject({ origin: "route", wishes: false });

  // Outage-frozen verified project (t.backend) is refused by addToWishes without mutating wishes.
  expect(registry.list(true).find(({ root }) => root === t.backend)).toMatchObject({ origin: "t3", t3Status: "verified", wishes: false });
  expect(registry.addToWishes("Backend", t.backend)).toBe("invalid_root");
  expect(registry.list(true).find(({ root }) => root === t.backend)?.wishes).toBe(false);

  // Outage-frozen t3+missing project is also refused by addToWishes without mutating wishes.
  t.db.run("UPDATE project_registry SET t3_status = 'missing', t3_project_id = NULL WHERE root = ?", [t.backend]);
  expect(registry.list(true).find(({ root }) => root === t.backend)).toMatchObject({ origin: "t3", t3Status: "missing", wishes: false });
  expect(registry.addToWishes("Backend", t.backend)).toBe("invalid_root");
  expect(registry.list(true).find(({ root }) => root === t.backend)?.wishes).toBe(false);
  t.settings = preOutage;
});
