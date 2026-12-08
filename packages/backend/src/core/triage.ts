import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { buildChildEnv, DISPATCH_RESERVED_WORDS, type ProjectRoute, TriageApplySchema } from "@pa/shared";
import { canonicalizePath, expandHome, getConfiguredRoots, isLexicallyWithinRoot } from "@pa/shared/paths";
import { stringify } from "yaml";
import { preflightMeeting } from "../ingest/openwhispr/executor";
import { type OpenWhisprWatcher } from "../ingest/openwhispr/watcher";
import { type CatalogProject, rootKey } from "./catalog";
import { type OwnedBackup, PA_CONFIG_FILE, PA_DEFAULTS, PA_DIR } from "./fileMap";
import { type ProjectRegistry } from "./registry";
import { slugify } from "./router";
import { atomicWrite, isGitTracked, readRegularFile, readText, resolveSafePath } from "./safety";
import { type SettingsStore } from "./settings";

export class TriageError extends Error {}

const applying = new WeakMap<OpenWhisprWatcher, Set<string>>();

function scaffoldFiles(name: string) {
  return {
    "README.md": `# ${name.replace(/\s+/g, " ")}\n`,
    ".gitignore": `/${PA_DIR}/\n`,
  };
}

const scaffoldDirs = ["", PA_DIR, `${PA_DIR}/log`, `${PA_DIR}/meetings`, `${PA_DIR}/meetings/raw`, ".meetings", ".meetings/raw", ".todos"];
const optionalEmptyPaFiles = new Set<string>([PA_DEFAULTS.todo_target, PA_DEFAULTS.timeline, PA_DEFAULTS.wishes]);
const PA_LOG_FILE_PATTERN = /^\.personal-assistant\/log\/\d{4}-\d{2}\.jsonl$/;

function isUnmodifiedPaConfig(text: string | undefined, projectId: string): boolean {
  return text !== undefined && text === stringify({ id: projectId });
}

function isAllowedScaffoldFile(subpath: string, content: string | undefined, files: Map<string, string>, projectId: string): boolean {
  if (subpath === ".gitignore") return content === files.get(subpath) || content === "/.meetings/raw/\n";
  if (files.has(subpath)) return content === files.get(subpath);
  if (subpath === ".todos/README.md") return content === "# Tasks\n";
  if (subpath === ".meetings/timeline.md") return content === "# Timeline\n";
  if (subpath === PA_CONFIG_FILE) return isUnmodifiedPaConfig(content, projectId);
  if (PA_LOG_FILE_PATTERN.test(subpath)) return content !== undefined;
  return optionalEmptyPaFiles.has(subpath) && content === "";
}

function removeScaffold(root: string, name: string, projectId: string, ownedBackups: readonly OwnedBackup[] = []): boolean {
  const files = new Map(Object.entries(scaffoldFiles(name)));
  const owned = new Map(ownedBackups.map((b) => [b.path, b.sha256]));
  const ownedBatchDirs = new Set(ownedBackups.map(({ path }) => path.split("/").slice(0, 3).join("/")));
  const matchesOwnedBackup = (subpath: string, fullPath: string) => {
    const expected = owned.get(subpath);
    if (expected === undefined) return false;
    const raw = readRegularFile(fullPath);
    return raw !== undefined && Bun.CryptoHasher.hash("sha256", raw, "hex") === expected;
  };
  const found: string[] = [];
  const historyDirs: string[] = [];
  for (const dir of scaffoldDirs) {
    const path = join(root, dir);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory() || resolveSafePath(path, root, [root]) !== path) return false;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const subpath = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && scaffoldDirs.includes(subpath)) continue;
      // Only remove history files whose path and raw bytes match PA-owned backups from this lifecycle.
      if (subpath === `${PA_DIR}/history` && entry.isDirectory() && owned.size > 0) {
        const histPath = join(root, subpath);
        if (resolveSafePath(histPath, root, [root]) !== histPath) return false;
        for (const batch of readdirSync(histPath, { withFileTypes: true })) {
          const batchSub = `${subpath}/${batch.name}`;
          if (!batch.isDirectory() || !ownedBatchDirs.has(batchSub)) return false;
          const batchPath = join(root, batchSub);
          if (resolveSafePath(batchPath, root, [root]) !== batchPath) return false;
          for (const item of readdirSync(batchPath, { withFileTypes: true })) {
            const itemSub = `${batchSub}/${item.name}`;
            const itemFull = join(root, itemSub);
            if (!item.isFile() || isGitTracked(itemFull) || !matchesOwnedBackup(itemSub, itemFull)) return false;
            found.push(itemSub);
          }
          historyDirs.push(batchSub);
        }
        historyDirs.push(subpath);
        continue;
      }
      if (!entry.isFile() || isGitTracked(join(root, subpath)) || !isAllowedScaffoldFile(subpath, readText(join(root, subpath)), files, projectId)) return false;
      found.push(subpath);
    }
  }
  for (const subpath of found) {
    const path = join(root, subpath);
    if (resolveSafePath(path, root, [root]) !== path || isGitTracked(path) || (!matchesOwnedBackup(subpath, path) && !isAllowedScaffoldFile(subpath, readText(path), files, projectId))) return false;
    unlinkSync(path);
  }
  for (const dir of [...historyDirs, ...[...scaffoldDirs].reverse()]) {
    const path = join(root, dir);
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) rmdirSync(path);
  }
  return true;
}

export async function scaffoldProject(options: {
  settings: SettingsStore;
  registry: ProjectRegistry;
  noteId: number;
  name: string;
  slug?: string;
  parent: "privat" | "projects";
  unique?: boolean;
  homeDir?: string;
}) {
  const { settings, registry, noteId, homeDir } = options;
  let name = options.name.normalize("NFC");
  const baseId = slugify((options.slug ?? name).normalize("NFC"), "project");
  let routeId = baseId;
  let scaffolded: string | undefined;
  const saved = await settings.updateRoutes((validate) => {
    const current = settings.get();
    const parent = expandHome(current.config.roots[options.parent], homeDir);
    const projects = registry.list(true);
    const ids = new Set([...current.routes.routes.map(({ id }) => id), ...registry.reservedIds()]);
    const roots = new Set([...current.routes.routes.map(({ root_path }) => root_path), ...projects.map(({ root }) => root)].map((path) => {
      try {
        return rootKey(canonicalizePath(path, homeDir));
      } catch {
        return null;
      }
    }));
    const canonicalParent = canonicalizePath(parent, homeDir);
    const reserved = (id: string) => roots.has(rootKey(join(canonicalParent, id)));
    if (options.unique) {
      const aliases = new Set([
        ...ids, ...DISPATCH_RESERVED_WORDS, ...current.config.voice.computer_use_prefixes,
        ...current.routes.routes.flatMap((route) => [route.name ?? route.id, ...route.tags]),
      ].map((alias) => alias.trim().toLowerCase()));
      for (let n = 2; aliases.has(routeId) || reserved(routeId) || lstatSync(join(parent, routeId), { throwIfNoEntry: false }); n++) {
        routeId = `${baseId}-${n}`;
      }
      name = routeId;
    }
    if (ids.has(routeId)) throw new TriageError("Project ID is already in use");
    if (reserved(routeId)) throw new TriageError("Project folder is already in use");
    const root = join(parent, routeId);
    const candidate = validate({
      ...current.routes,
      routes: [
        ...current.routes.routes,
        {
          id: routeId,
          name,
          root_path: root,
          raw_transcripts_dir: PA_DEFAULTS.raw_transcripts,
          notes_dir: PA_DEFAULTS.meetings,
          todos_path: PA_DEFAULTS.todo_target,
          timeline_path: PA_DEFAULTS.timeline,
        },
      ],
    });
    const project = resolveSafePath(root, parent, getConfiguredRoots(current.config), homeDir);
    const route = candidate.routes.routes.find(({ id }) => id === routeId);
    if (!route) throw new TriageError("Project validation failed");
    const decision = registry.checkRegister({ id: routeId, root: project, name, origin: "route" });
    if (!decision.ok) throw new TriageError(decision.reason);
    preflightMeeting(noteId, route, candidate.config, homeDir);

    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (lstatSync(root, { throwIfNoEntry: false })) throw new TriageError("Project folder is already in use");
    mkdirSync(root, { mode: 0o700 });
    scaffolded = project;
    for (const [file, content] of Object.entries(scaffoldFiles(name))) {
      atomicWrite(resolveSafePath(join(root, file), root, [parent]), content, { expected: null });
    }
    return candidate;
  }, false, (written) => {
    if (!scaffolded) throw new TriageError("Project validation failed");
    if (!registry.register({ id: routeId, root: scaffolded, name, origin: "route" }, written)) {
      throw new TriageError("Project registration failed");
    }
  }).catch((error: unknown) => {
    try {
      if (scaffolded) removeScaffold(scaffolded, name, routeId);
    } catch {
      // Preserve anything added to the scaffold after creation.
    }
    throw error;
  });
  const route = saved.routes.routes.find(({ id }) => id === routeId);
  if (!route || !scaffolded) throw new TriageError("Project validation failed");
  const resolved = registry.resolve(routeId, scaffolded, true);
  return { ...(resolved ?? { route, source: "config" as const }), root: scaffolded };
}

export async function removeAutoProject(settings: SettingsStore, registry: ProjectRegistry, project: { route: ProjectRoute; root: string },
  homeDir?: string, parentRoot: "privat" | "projects" = "privat", ownedBackups: readonly OwnedBackup[] = []) {
  let removed = false;
  await settings.updateRoutes((validate) => {
    const current = settings.get();
    const { route, root } = project;
    const live = current.routes.routes.find(({ id }) => id === route.id);
    if (JSON.stringify(route) !== JSON.stringify(live)) return current;
    const parent = expandHome(current.config.roots[parentRoot], homeDir);
    const configured = getConfiguredRoots(current.config);
    try {
      if (resolveSafePath(route.root_path, parent, configured, homeDir) !== root) return current;
    } catch {
      return current;
    }
    const otherRoots = [...configured, ...current.routes.routes.filter(({ id }) => id !== route.id).map(({ root_path }) => root_path)];
    const same = (a: string, b: string) => isLexicallyWithinRoot(a, b, homeDir) && isLexicallyWithinRoot(b, a, homeDir);
    if (otherRoots.some((path) => same(path, root) || same(path, route.root_path))) return current;
    const next = validate({ ...current.routes, routes: current.routes.routes.filter(({ id }) => id !== route.id) });
    try {
      removed = removeScaffold(root, route.name ?? route.id, route.id, ownedBackups);
      return removed ? next : current;
    } catch {
      return current;
    }
  }, false, (written) => {
    if (removed) registry.remove(project.route.id, written);
  });
}

export function initGit(root: string): boolean {
  try {
    return Bun.spawnSync({ cmd: ["git", "init", "-b", "main"], cwd: root, env: buildChildEnv(),
      stdout: "ignore", stderr: "ignore", timeout: 3000, killSignal: "SIGKILL" }).success;
  } catch {
    return false;
  }
}

export async function applyTriage(options: {
  watcher: OpenWhisprWatcher;
  settings: SettingsStore;
  id: string;
  input: unknown;
  homeDir?: string;
}) {
  const { watcher, settings, id, homeDir } = options;
  const request = TriageApplySchema.parse(options.input);
  const item = watcher.pendingById(id);
  const claims = applying.get(watcher) ?? new Set<string>();
  applying.set(watcher, claims);
  if (!item || claims.has(id)) throw new TriageError("Triage item is no longer available");
  claims.add(id);
  try {
    if (request.action === "dismiss") return { status: await watcher.resolveTriage(item, request) };
    if ((request.action === "merge") !== (item.kind === "review_new_project")) {
      throw new TriageError("Action is unavailable for this triage item");
    }
    if (!watcher.readNote(item.note_id)) throw new TriageError("The OpenWhispr note no longer exists");
    if (request.action === "attach" || request.action === "merge") {
      const project = watcher.registry.resolve(request.project_id, null, true);
      if (!project) throw new TriageError("Unknown project");
      preflightMeeting(item.note_id, project.route, settings.get().config, homeDir, false, project.effectiveMap);
      return { status: await watcher.resolveTriage(item, { action: request.action, project }), route: project.route };
    }

    const project = await scaffoldProject({ settings, registry: watcher.registry, noteId: item.note_id,
      name: request.name, parent: request.parent, homeDir });
    let status;
    try {
      status = await watcher.resolveTriage(item, { action: "new_project", project });
    } catch (error) {
      await removeAutoProject(settings, watcher.registry, project, homeDir, request.parent).catch(() => undefined);
      throw error;
    }
    if (request.git_init && !initGit(project.root)) {
      return { status, route: project.route, warning: "The meeting was filed, but Git initialization failed" };
    }
    return { status, route: project.route };
  } finally {
    claims.delete(id);
  }
}
