import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectRouteSchema } from "@pa/shared";
import { loadValidated } from "@pa/shared/paths";
import { createProjectCatalog } from "../src/core/catalog";
import { createProjectRegistry } from "../src/core/registry";
import { openState } from "../src/core/state";
import { buildProjectCard, defaultClassification, meetingRoutingDecision, routeDocument } from "../src/core/router";
import { meetingSummaryLine } from "../src/ingest/openwhispr/render";

test("meeting catalog filters T3 roots, retains explicit IDs, and keeps registered projects once T3 drops them", () => {
  using fixture = temp();
  const projects = fixture.dir("projects");
  const outside = fixture.dir("outside");
  const parent = fixture.dir("projects/parent");
  const leaf = fixture.dir("projects/parent/leaf");
  const alpha = fixture.dir("projects/a/Same");
  const beta = fixture.dir("projects/b/Same");
  const explicit = fixture.dir("projects/explicit");
  const linked = fixture.dir("projects/linked");
  writeFileSync(join(linked, ".git"), "gitdir: ../elsewhere");
  const symlink = join(projects, "alias");
  symlinkSync(leaf, symlink);
  const excluded = fixture.dir("projects/excluded/project");
  const archived = fixture.dir("projects/archived");
  const deleted = fixture.dir("projects/deleted");
  const t3 = join(fixture.root, "t3.db");
  using db = new Database(t3);
  db.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)");
  for (const path of [projects, outside, parent, leaf, alpha, beta, explicit, linked, symlink, excluded, archived, deleted,
    fixture.dir("projects/demo-wt"), fixture.dir("projects/week-backup"), fixture.dir("projects/.hidden")]) {
    db.run("INSERT INTO projection_projects VALUES (?, ?, ?, ?)", [path, path, path === archived ? "now" : null, path === deleted ? "now" : null]);
  }
  const config = { version: 1, roots: { projects, privat: projects }, threads: { t3_state_db: t3 } };
  const routes = { version: 1, routes: [{ id: "configured", root_path: explicit }] };
  let settings = loadValidated({ ...config, router: { discovery: { exclude: [join(projects, "excluded")] } } }, routes);
  let now = 0;
  const state = openState(fixture.dir("state"));
  const catalog = createProjectCatalog(createProjectRegistry({ db: state, settings: () => settings, homeDir: fixture.root, now: () => now }));
  const ids = () => catalog().map(({ route }) => route.id);
  const digest = Bun.CryptoHasher.hash("sha256", beta, "hex").slice(0, 6);
  const all = ["configured", "same", `same-${digest}`, "parent", "leaf"];
  expect(ids()).toEqual(all);
  expect(catalog().map(({ source }) => source)).toEqual(["config", "discovered", "discovered", "discovered", "discovered"]);
  db.run("DELETE FROM projection_projects WHERE workspace_root = ?", [leaf]);
  now += 60_000;
  expect(ids()).toEqual(all);
  settings = loadValidated({ ...config, router: { discovery: { t3: false } } }, routes);
  expect(ids()).toEqual(["configured"]);
  settings = loadValidated({ ...config, router: { discovery: { exclude: [join(projects, "a"), join(projects, "excluded")] } } }, routes);
  expect(ids()).toEqual(["configured", `same-${digest}`, "parent", "leaf"]);
  settings = loadValidated({ ...config, router: { discovery: { exclude: [join(projects, "excluded")] } } }, routes);
  rmSync(leaf, { recursive: true });
  expect(createProjectCatalog(createProjectRegistry({ db: state, settings: () => settings, homeDir: fixture.root }))().map(({ route }) => route.id))
    .toEqual(["configured", "same", `same-${digest}`, "parent"]);
  state.close();
});

test("project cards cap context, skip escaping README links, and use the last three PA note summaries", () => {
  using fixture = temp();
  const root = fixture.dir("roots/client");
  const notes = fixture.dir("roots/client/.meetings");
  const outside = join(fixture.dir("outside"), "README.md");
  writeFileSync(outside, "OUTSIDE TEXT");
  symlinkSync(outside, join(root, "README.md"));
  writeFileSync(join(root, "CLAUDE.md"), `# Heading\n\n${"Project paragraph ".repeat(30)}\n\nEXTRA PARAGRAPH`);
  for (let n = 1; n <= 4; n++) {
    const path = join(notes, `openwhispr-${n}.md`);
    writeFileSync(path, `${meetingSummaryLine(n, `summary-${n} ${"long ".repeat(100)}`)}\nBODY TEXT`);
    utimesSync(path, n, n);
  }
  const config = loadValidated({ version: 1, roots: { privat: join(fixture.root, "roots") } }, { version: 1, routes: [] }).config;
  const route = ProjectRouteSchema.parse({ id: "client", name: "Client", root_path: root, people: ["Person"], keywords: ["keyword"] });
  const card = buildProjectCard(route, config);
  expect(card.length).toBeLessThanOrEqual(600);
  for (const text of ["client", "Client", "Person", "keyword", "Project paragraph", "summary-4", "summary-3", "summary-2"]) {
    expect(card).toContain(text);
  }
  for (const text of ["OUTSIDE TEXT", "Heading", "EXTRA PARAGRAPH", "BODY TEXT", "summary-1"]) {
    expect(card).not.toContain(text);
  }
});

test("project cards describe a project from both CLAUDE.md and README.md", () => {
  using fixture = temp();
  const root = fixture.dir("roots/both");
  writeFileSync(join(root, "CLAUDE.md"), "# Project\n\nHost application context.");
  writeFileSync(join(root, "README.md"), "# Service\n\nTechnical service overview.");
  const config = loadValidated({ version: 1, roots: { privat: join(fixture.root, "roots") } }, { version: 1, routes: [] }).config;
  const card = buildProjectCard(ProjectRouteSchema.parse({ id: "both", root_path: root }), config);
  expect(card).toContain("Host application context.");
  expect(card).toContain("Technical service overview.");
});

test("the classifier ranks cards locally and only accepts IDs on the 25 cards it sends", async () => {
  using fixture = temp();
  const config = loadValidated({ version: 1, roots: { privat: fixture.root } }, { version: 1, routes: [] }).config;
  const routes = Array.from({ length: 27 }, (_, i) => ProjectRouteSchema.parse({
    id: `route-${i}`, root_path: join(fixture.root, `route-${i}`), keywords: i === 26 ? ["quartz"] : [],
  }));
  const result = await routeDocument({ title: "Quartz meeting", content: "", transcript: "synthetic transcript" }, routes, config,
    async (_task, prompt, schema) => {
      const cards: string[] = JSON.parse(prompt.split("\n\n")[2] ?? "[]");
      expect(cards).toHaveLength(25);
      expect(cards[0]).toContain("route-26");
      expect(schema.safeParse(defaultClassification("Quartz meeting", "route-25", "Matched")).success).toBe(false);
      expect(schema.safeParse({ ...defaultClassification("Quartz meeting", "route-26", "Matched"),
        candidate_project_ids: ["route-25"] }).success).toBe(false);
      expect(prompt).toContain("List plausible alternatives to project_id in candidate_project_ids");
      const data = schema.parse({ ...defaultClassification("Quartz meeting", "route-26", "Matched"),
        candidate_project_ids: ["route-0", "route-26", "route-0", "route-1"] });
      return { data, providerId: "anthropic", model: "test" };
    });
  expect(result.route?.id).toBe("route-26");
  expect(result.classification.candidate_project_ids).toEqual(["route-26", "route-0", "route-1"]);
});

test("meeting routing applies the confidence thresholds and requires a project for auto-file", () => {
  const { config } = loadValidated({ version: 1 }, { version: 1, routes: [] });
  const decision = (projectId: string | null, confidence: number) =>
    meetingRoutingDecision({ ...defaultClassification("Title", projectId, "Reason"), confidence }, config);
  expect(decision("project", 0.5)).toBe("auto");
  expect(decision("project", 0.49)).toBe("inbox");
  expect(decision(null, 0.9)).toBe("new_project");
  expect(decision(null, 0.1)).toBe("new_project");
  expect(decision("project", 0.09)).toBe("new_project");
  expect(decision(null, 0.09)).toBe("new_project");
});

function temp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-routing-")));
  return {
    root,
    dir(name: string) {
      const path = join(root, name);
      mkdirSync(path, { recursive: true });
      return path;
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
}
