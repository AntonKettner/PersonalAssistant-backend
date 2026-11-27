import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TriageApplySchema } from "@pa/shared";
import { expandHome, getConfiguredRoots } from "@pa/shared/paths";
import { preflightMeeting } from "../ingest/openwhispr/executor";
import { type OpenWhisprWatcher } from "../ingest/openwhispr/watcher";
import { slugify } from "./router";
import { atomicWrite, resolveSafePath } from "./safety";
import { type SettingsStore } from "./settings";

const applying = new WeakMap<OpenWhisprWatcher, Set<string>>();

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
  if (!item || claims.has(id)) throw new Error("Triage item is no longer available");
  claims.add(id);
  try {
    if (request.action !== "dismiss" && !watcher.readNote(item.note_id)) throw new Error("The OpenWhispr note no longer exists");
    if (request.action === "dismiss") {
      return { status: await watcher.resolveTriage(item, request) };
    }
    if (request.action === "attach") {
      const current = settings.get();
      const route = current.routes.routes.find(({ id }) => id === request.project_id);
      if (!route) throw new Error("Unknown project");
      preflightMeeting(item.note_id, route, current.config, homeDir, true);
      return { status: await watcher.resolveTriage(item, { action: "attach", route }), route };
    }

    const name = request.name.normalize("NFC");
    const routeId = slugify(name, "project");
    let scaffolded: string | undefined;
    const saved = await settings.updateRoutes((validate) => {
      const current = settings.get();
      const parent = expandHome(current.config.roots[request.parent], homeDir);
      const root = join(parent, routeId);
      const candidate = validate({ ...current.routes, routes: [...current.routes.routes, { id: routeId, name, root_path: root }] });
      const project = resolveSafePath(root, parent, getConfiguredRoots(current.config), homeDir);
      const route = candidate.routes.routes.find(({ id }) => id === routeId);
      if (!route) throw new Error("Project validation failed");
      preflightMeeting(item.note_id, route, candidate.config, homeDir);

      mkdirSync(parent, { recursive: true, mode: 0o700 });
      mkdirSync(root, { mode: 0o700 });
      scaffolded = project;
      const write = (file: string, content: string) => atomicWrite(resolveSafePath(join(root, file), root, [parent]), content);
      mkdirSync(resolveSafePath(join(root, ".meetings", "raw"), root, [parent]), { recursive: true, mode: 0o700 });
      write(".todos/README.md", "# Tasks\n");
      write(".meetings/timeline.md", "# Timeline\n");
      write("README.md", `# ${name.replace(/\s+/g, " ")}\n`);
      write(".gitignore", "/.meetings/raw/\n");
      if (request.git_init) {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
        const git = Bun.spawnSync({ cmd: ["git", "init", "-b", "main"], cwd: project, env,
          stdout: "ignore", stderr: "ignore", timeout: 3000, killSignal: "SIGKILL" });
        if (!git.success) throw new Error("Git initialization failed");
      }
      return candidate;
    }).catch((error: unknown) => {
      if (scaffolded) rmSync(scaffolded, { recursive: true, force: true });
      throw error;
    });
    const route = saved.routes.routes.find(({ id }) => id === routeId);
    if (!route) throw new Error("Project validation failed");
    return { status: await watcher.resolveTriage(item, { action: "new_project", route }), route };
  } finally {
    claims.delete(id);
  }
}
