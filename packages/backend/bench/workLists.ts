// Times the Work tab's list endpoints in-process against a copy of the real state: `bun packages/backend/bench/workLists.ts [--runs N] [--cold N] | --serve <socket>`.
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildChildEnv } from "@pa/shared";
import { expandHome, getConfiguredRoots } from "@pa/shared/paths";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createChatWishes, type WishesDiscovery } from "../src/automations/chatWishes";
import { createManualProjects } from "../src/main";
import { createProviderRunner } from "../src/core/providers";
import { createProjectRegistry } from "../src/core/registry";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings, resolveRuntimeDirs } from "../src/core/settings";
import { openState, setKv } from "../src/core/state";
import { createOpenWhisprReader } from "../src/ingest/openwhispr/db";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { defaultStateDb, readT3Projects } from "../src/threads/binding";
import { createThreadService } from "../src/threads/service";
import { createT3Cli } from "../src/threads/t3";
import { createTodoSessions } from "../src/todos/todosEdit";
import type { VoiceDispatcher } from "../src/voice/dispatch";

const PATHS = ["/api/chat-wishes", "/api/todos", "/api/activity?limit=50"];
const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? NaN;

function copyState(): { dir: string; configDir: string } {
  const real = resolveRuntimeDirs();
  const dir = mkdtempSync(join(tmpdir(), "pa-bench-"));
  const configDir = join(dir, "config");
  cpSync(real.configDir, configDir, { recursive: true });
  const src = new Database(join(real.stateDir, "state.db"), { readonly: true });
  src.run(`VACUUM INTO '${join(dir, "state.db").replaceAll("'", "''")}'`);
  src.close();
  return { dir, configDir };
}

function build(stateDir: string, configDir: string) {
  const dirs = { ...resolveRuntimeDirs(), stateDir, configDir, socketPath: join(stateDir, "pa.sock") };
  const db = openState(stateDir);
  // The watcher would otherwise run the one-way ownership migration, which writes into project folders.
  setKv(db, "ownership_migrated_v1", "1");
  const settings = loadSettings(dirs);
  const baseEnv = buildChildEnv(process.env);
  const signal = new AbortController().signal;
  const events = createEventHub();
  const providers = createProviderRunner({ db, config: () => settings.get().config, baseEnv, searchPath: () => baseEnv.PATH ?? "", signal, notify: () => {} });
  const registry = createProjectRegistry({ db, settings: settings.get, homeDir: dirs.homeDir });
  const projects = () => registry.catalog();
  const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => projects().map(({ route }) => route), homeDir: dirs.homeDir, log: () => {} });
  const todoSessions = createTodoSessions();
  const watcher = createOpenWhisprWatcher({
    db, settings, read, providers, ...dirs, registry, hasOpenTodoSession: () => false, hasOpenWishSession: () => false,
    signal, log: () => {}, notify: () => {},
  });
  const t3 = createT3Cli({ cli: () => null, env: () => baseEnv, baseDir: () => undefined, model: () => settings.get().config.threads });
  const threads = createThreadService({ db, settings: settings.get, t3, homeDir: dirs.homeDir, available: () => false, projects });
  const discover: WishesDiscovery = () => {
    const rows = readT3Projects(defaultStateDb(settings.get(), dirs.homeDir));
    if (!rows.ok) return { ok: false, reason: "t3_discovery" };
    const titles = new Map(rows.rows.map((row) => [row.project_id, row.title?.trim()]));
    return { ok: true, projects: registry.list().flatMap(({ t3ProjectId, root, name }) =>
      t3ProjectId ? [{ projectId: t3ProjectId, root, name: titles.get(t3ProjectId) || basename(root) || name }] : []) };
  };
  const chatWishes = createChatWishes({
    db, providers, registry, writer: watcher.writer, homeDir: dirs.homeDir,
    allowedRoots: () => getConfiguredRoots(settings.get().config).map((root) => expandHome(root, dirs.homeDir)),
    t3: { listThreads: async () => [], showThread: async () => null } as unknown as Parameters<typeof createChatWishes>[0]["t3"],
    config: () => ({ ...settings.get().config.automations.chat_wishes, enabled: false }),
    discover, manual: createManualProjects(registry),
  });
  return createApi({
    db, settings, watcher, dispatcher: {} as VoiceDispatcher, secrets: createSecretsStore(), events, homeDir: dirs.homeDir,
    resolveCli: () => null, paBin: () => null, signal, threads, chatWishes, todoSessions,
  });
}

async function time(api: ReturnType<typeof createApi>, path: string): Promise<number> {
  const start = performance.now();
  const response = await api(new Request(`http://pa${path}`), { timeout() {} } as never);
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`${path} → ${response.status}`);
  return performance.now() - start;
}

// One endpoint per fresh process and state copy, so no earlier read warms or advances what this one measures.
async function child(stateDir: string, configDir: string, path: string) {
  process.stdout.write(JSON.stringify(await time(build(stateDir, configDir), path)));
}

// Serves the read-only API on a socket for the app harness; no background loops run, so nothing writes to projects.
async function serve(socketPath: string) {
  const { dir, configDir } = copyState();
  const api = build(dir, configDir);
  rmSync(socketPath, { force: true });
  const readOnly = (request: Request) =>
    request.method === "GET" && /^\/api\/(chat-wishes|todos|activity)$/.test(new URL(request.url).pathname);
  Bun.serve({
    unix: socketPath,
    fetch: (request, server) => (readOnly(request) ? api(request, server as never) : new Response("Not served", { status: 404 })),
  });
  console.log(JSON.stringify({ socket: socketPath }));
  const stop = () => { rmSync(dir, { recursive: true, force: true }); rmSync(socketPath, { force: true }); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
}

async function main() {
  if (process.argv.includes("--child")) return child(process.argv[3]!, process.argv[4]!, process.argv[5]!);
  const serveAt = process.argv.indexOf("--serve");
  if (serveAt >= 0) return serve(process.argv[serveAt + 1]!);
  const runs = arg("--runs", 20);
  const colds = arg("--cold", 5);
  const { dir, configDir } = copyState();
  try {
    const cold: Record<string, number[]> = Object.fromEntries(PATHS.map((p) => [p, []]));
    for (let i = 0; i < colds; i++) {
      for (const path of PATHS) {
        const copy = copyState();
        try {
          const proc = Bun.spawnSync([process.execPath, import.meta.path, "--child", copy.dir, copy.configDir, path], { stderr: "inherit" });
          cold[path]!.push(JSON.parse(proc.stdout.toString()) as number);
        } finally {
          rmSync(copy.dir, { recursive: true, force: true });
        }
      }
    }
    const api = build(dir, configDir);
    const warm: Record<string, number[]> = Object.fromEntries(PATHS.map((p) => [p, []]));
    for (const path of PATHS) await time(api, path);
    for (let i = 0; i < runs; i++) for (const path of PATHS) warm[path]!.push(await time(api, path));
    const row = (xs: number[]) => `p50 ${pct(xs, 0.5).toFixed(1)}  p95 ${pct(xs, 0.95).toFixed(1)}`;
    for (const path of PATHS) console.log(`${path.padEnd(24)} cold ${row(cold[path]!)}   warm ${row(warm[path]!)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
