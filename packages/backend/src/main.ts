import { existsSync, fchmodSync, ftruncateSync, lstatSync, readFileSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { buildChildEnv, HealthResponseSchema } from "@pa/shared";
import { expandHome, getConfiguredRoots, isPlainPath, sandboxRoots } from "@pa/shared/paths";
import { releaseLock, tryAcquireLock } from "@pa/shared/lock";
import { createEventHub } from "./api/events";
import { onLogAppended } from "./core/activityLog";
import { createChatWishes, type ManualProjects, WISHES_DIR, WISHES_FILE, type WishesDiscovery } from "./automations/chatWishes";
import { PA_DIR } from "./core/fileMap";
import { createApi, serveApi, VERSION } from "./api/server";
import { createParentSuggestions } from "./core/parentSuggestions";
import { createProviderRunner, resolveCli, scheduleProviderRunPruning } from "./core/providers";
import { createProjectRegistry, type ProjectRegistry, wishesEligible } from "./core/registry";
import { isMissing, pruneBackups, resolveSafePath } from "./core/safety";
import { createSecretsStore } from "./core/secrets";
import { loadSettings, privateDir, resolveRuntimeDirs } from "./core/settings";
import { openState } from "./core/state";
import { createOpenWhisprReader } from "./ingest/openwhispr/db";
import { createOpenWhisprWatcher } from "./ingest/openwhispr/watcher";
import { defaultStateDb, readT3Projects } from "./threads/binding";
import { createThreadService } from "./threads/service";
import { createT3Cli } from "./threads/t3";
import { createTodoSessions } from "./todos/todosEdit";
import { createUsageHistory, usageSources } from "./usage/history";
import { createUsageLimits } from "./usage/limits";
import { createFeatureUsage } from "./usage/features";
import { createPricing } from "./usage/pricing";
import { createVoiceDispatcher, runOsascript } from "./voice/dispatch";

export const EXIT_CONFIG = 78;
export const EXIT_ALREADY_RUNNING = 2;

// Deterministic startup failures that a supervisor restart cannot fix.
class ConfigError extends Error {}

const log = (error: string) => process.stderr.write(`${JSON.stringify({ error })}\n`);

async function loginEnv(stateDir: string, signal: AbortSignal): Promise<Record<string, string>> {
  const baseEnv = { ...buildChildEnv(process.env), PA_STATE_DIR: stateDir };
  const shell = process.env.SHELL;
  if (!shell) return baseEnv;
  try {
    const child = Bun.spawn({
      cmd: [shell, "-lc", 'printf "\\n__PA_PATH__%s__PA_END__\\n" "$PATH"'], env: baseEnv,
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 3000, killSignal: "SIGKILL", signal,
    });
    const [stdout, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const path = stdout.match(/^__PA_PATH__(.*?)__PA_END__$/m)?.[1];
    if (status === 0 && path) return { ...baseEnv, PATH: path };
  } catch {
    return baseEnv;
  }
  return baseEnv;
}

async function isHealthy(socketPath: string): Promise<boolean> {
  try {
    const response = await fetch("http://localhost/api/health", { unix: socketPath, signal: AbortSignal.timeout(2000) });
    return response.ok && HealthResponseSchema.safeParse(await response.json()).success;
  } catch {
    return false;
  }
}

function resolvePaBin(path: string | undefined): string | null {
  const configured = process.env.PA_BIN;
  if (configured) return isAbsolute(configured) && existsSync(configured) ? configured : null;
  const bundled = join(dirname(process.execPath), "pa");
  return existsSync(bundled) ? bundled : resolveCli("pa", path);
}

// Manual Wishes projects: wishes-eligible explicit entries, plus orphaned T3 folders with a plain '.chat-wishes' dir.
export function createManualProjects(registry: ProjectRegistry): ManualProjects {
  return {
    list: () => {
      const entries = registry.list();
      const readable = registry.t3Readable();
      return entries
        .filter((entry) => {
          if (!wishesEligible(entry, readable)) return false;
          return entry.wishes || (
            entry.origin === "t3" &&
            entry.t3Status === "missing" &&
            registry.admits(entry.root) &&
            (isPlainPath(join(entry.root, WISHES_DIR), "dir") || isPlainPath(join(entry.root, PA_DIR, WISHES_FILE), "file"))
          );
        })
        .map(({ name, root }) => ({ name, root }));
    },
    add: (name, root) => registry.addToWishes(name, root),
    remove: (root) => registry.removeRoot(root),
    admits: (root) => registry.admits(root),
  };
}

async function main() {
  const dirs = resolveRuntimeDirs();
  if (Buffer.byteLength(dirs.socketPath) >= 104) {
    log("socket_path_too_long");
    process.exitCode = EXIT_CONFIG;
    return;
  }
  const supervised = process.env.PA_SUPERVISED === "1";
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const secrets = createSecretsStore();
  if (supervised) {
    void secrets.readFrames(Bun.stdin.stream(), () => log("secrets.invalid_frame")).catch(() => log("secrets.stdin")).finally(() => {
      stop();
      setTimeout(() => process.exit(0), 1000).unref();
    });
  }
  let lock: number | null = null;
  let state: ReturnType<typeof openState> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let server: ReturnType<typeof serveApi> | undefined;
  const events = createEventHub();
  onLogAppended(() => events.workChanged(["todos", "wishes", "activity"]));
  try {
    privateDir(dirs.stateDir);
    const lockPath = join(dirs.stateDir, "backend.lock");
    const lockStat = lstatSync(lockPath, { throwIfNoEntry: false });
    if (lockStat && !lockStat.isFile()) throw new ConfigError("Invalid lock file");
    const deadline = performance.now() + 2000;
    do {
      if (shutdown.signal.aborted) return;
      lock = tryAcquireLock(lockPath);
      if (lock !== null) break;
      await Bun.sleep(100);
    } while (performance.now() < deadline);
    if (lock === null) {
      if (!supervised && await isHealthy(dirs.socketPath)) return;
      let pid: number | null = null;
      try {
        const stored = Number(readFileSync(lockPath, "utf8"));
        if (Number.isSafeInteger(stored) && stored > 0) pid = stored;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      process.stderr.write(`${JSON.stringify({ error: "already_running", pid })}\n`);
      process.exitCode = supervised ? EXIT_ALREADY_RUNNING : 1;
      return;
    }
    fchmodSync(lock, 0o600);
    ftruncateSync(lock, 0);
    writeSync(lock, String(process.pid));
    state = openState(dirs.stateDir);
    let settings: ReturnType<typeof loadSettings>;
    try {
      settings = loadSettings(dirs, () => {
        log("settings.invalid");
        events.notify({ type: "hud.alert", message: "Settings file is invalid; keeping the last valid settings", level: "warning" });
      }, (event) => {
        events.notify(event);
        // Any route change (PUT /api/routes, triage or reassign creating a project) changes which projects list to-dos.
        if (event.type === "routes.updated") events.workChanged(["todos", "wishes"]);
      });
    } catch {
      log("config_invalid");
      process.exitCode = EXIT_CONFIG;
      return;
    }
    settings.watch(shutdown.signal);
    const { config } = settings.get();
    for (const name of ["inbox", "backups", "logs"]) {
      privateDir(resolveSafePath(join(dirs.stateDir, name), dirs.stateDir, [dirs.stateDir]));
    }
    pruneBackups(join(dirs.stateDir, "backups"));
    const baseEnv = await loginEnv(dirs.stateDir, shutdown.signal);
    const threadsConfig = () => settings.get().config.threads;
    // CLIs installed after startup or outside the login PATH (T3 Code uses <base dir>/bin).
    const t3BinDir = () => join(expandHome(threadsConfig()?.t3_base_dir ?? "~/.t3", dirs.homeDir), "bin");
    const userBins = () => [join(dirs.homeDir, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", t3BinDir()];
    const searchPath = () => [baseEnv.PATH, ...userBins()].filter(Boolean).join(":");
    const cli = (name: string) => resolveCli(name, searchPath());
    const providers = createProviderRunner({
      db: state, config: () => settings.get().config, baseEnv, searchPath, signal: shutdown.signal, notify: events.notify,
    });
    scheduleProviderRunPruning(state, shutdown.signal);
    const registry = createProjectRegistry({ db: state, settings: settings.get, homeDir: dirs.homeDir });
    const parentSuggestions = createParentSuggestions({
      db: state,
      registry,
      settings: settings.get,
      complete: providers.complete,
      homeDir: dirs.homeDir,
      signal: shutdown.signal,
      log: (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`),
    });
    registry.onInserted((ids) => parentSuggestions.enqueue(ids));
    const projects = () => registry.catalog();
    const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => projects().map(({ route }) => route), homeDir: dirs.homeDir, log });
    const todoSessions = createTodoSessions();
    let isWishEditing = (_root: string) => false;
    const watcher = createOpenWhisprWatcher({
      db: state, settings, read, providers, ...dirs, registry,
      hasOpenTodoSession: () => todoSessions.hasActive(),
      hasOpenWishSession: (root) => isWishEditing(root),
      signal: shutdown.signal, log, notify: events.notify,
    });
    const osascriptBin = process.env.PA_TEST_MODE === "1" ? process.env.PA_TEST_OSASCRIPT : undefined;
    const paBin = () => resolvePaBin(baseEnv.PATH);
    const t3Path = () => cli(threadsConfig()?.t3_cli ?? "t3");
    const t3 = createT3Cli({
      cli: t3Path, env: () => buildChildEnv(baseEnv),
      baseDir: () => { const dir = threadsConfig()?.t3_base_dir; return dir ? expandHome(dir, dirs.homeDir) : undefined; },
      model: threadsConfig,
    });
    const threads = createThreadService({
      db: state, settings: settings.get, t3, homeDir: dirs.homeDir, available: () => t3Path() !== null, projects,
      onStarted: () => events.workChanged(["threads"]),
      startsBlocked: sandboxRoots() !== null,
    });
    threads.start(shutdown.signal);
    // Registry projects bound to a T3 project, named by their T3 title.
    const discoverChatWishes: WishesDiscovery = () => {
      const read = readT3Projects(defaultStateDb(settings.get(), dirs.homeDir));
      if (!read.ok) return { ok: false, reason: "t3_discovery" };
      const titles = new Map(read.rows.map((row) => [row.project_id, row.title?.trim()]));
      return { ok: true, projects: registry.list().flatMap(({ t3ProjectId, root, name }) =>
        t3ProjectId ? [{ projectId: t3ProjectId, root, name: titles.get(t3ProjectId) || basename(root) || name }] : []) };
    };
    const manualProjects = createManualProjects(registry);
    const allowedRoots = () => getConfiguredRoots(settings.get().config).map((root) => expandHome(root, dirs.homeDir));
    const chatWishes = createChatWishes({
      db: state, providers, log,
      registry,
      writer: watcher.writer,
      allowedRoots,
      homeDir: dirs.homeDir,
      yieldForMeeting: () => watcher.hasPendingWork(),
      t3: {
        listThreads: (projectId) => t3.background(() => t3.listThreads(projectId)),
        showThread: (threadId, messages) => t3.background(() => t3.showThread(threadId, messages)),
      },
      config: () => settings.get().config.automations.chat_wishes,
      discover: discoverChatWishes,
      manual: manualProjects,
    });
    isWishEditing = (root) => chatWishes.isEditing(root);
    chatWishes.start(shutdown.signal);
    const dispatcher = createVoiceDispatcher({
      settings: settings.get, secrets: secrets.get, paBin, resolveCli: cli, notify: events.notify, homeDir: dirs.homeDir,
      socketPath: dirs.socketPath, osascript: (args, signal) => runOsascript(args, osascriptBin, signal),
      threads: { service: threads, t3, available: () => t3Path() !== null }, projects,
    });
    const insights = () => settings.get().config.insights;
    const definitions = () => settings.get().config.providers.definitions;
    const usageLimits = createUsageLimits({
      enabled: () => insights().subscription_usage === true, baseEnv, version: VERSION,
      claudeCli: () => cli(definitions().anthropic.cli_path), codexCli: () => cli(definitions().codex.cli_path),
      geminiCli: () => cli(definitions().google.cli_path),
    });
    const pricing = createPricing({ stateDir: dirs.stateDir });
    const usageHistory = createUsageHistory({
      db: state, enabled: () => insights().agent_usage_history === true, sources: () => usageSources(baseEnv, dirs.homeDir), pricing,
    });
    const featureUsage = createFeatureUsage({ db: state, pricing });
    const socketStat = lstatSync(dirs.socketPath, { throwIfNoEntry: false });
    if (socketStat && !socketStat.isSocket()) throw new ConfigError("Invalid socket path");
    if (socketStat) unlinkSync(dirs.socketPath);
    server = serveApi(dirs.socketPath, createApi({
      db: state, settings, watcher, dispatcher, secrets, events, homeDir: dirs.homeDir, resolveCli: cli, paBin, signal: shutdown.signal,
      threads, usageLimits, usageHistory, featureUsage, chatWishes, parentSuggestions, todoSessions,
      log: (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`),
    }));
    process.stdout.write(`${JSON.stringify({ socket: dirs.socketPath, pid: process.pid })}\n`);
    const poll = () => {
      try {
        watcher.poll();
      } catch {
        log("openwhispr.poll");
      }
      void watcher.writer.sweepAll().catch(() => {});
    };
    if (!shutdown.signal.aborted) {
      const loop = () => {
        poll();
        timer = setTimeout(loop, settings.get().config.openwhispr.poll_interval_sec * 1000);
      };
      loop();
      await new Promise<void>((resolve) => shutdown.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    clearTimeout(timer);
    await watcher.drain();
  } finally {
    clearTimeout(timer);
    onLogAppended(null);
    events.close();
    if (server) {
      await server.stop(true);
      rmSync(dirs.socketPath, { force: true });
    }
    state?.close();
    if (lock !== null) releaseLock(lock);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  if (process.argv.slice(2).includes("--version")) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  await main().catch((error: unknown) => {
    log("startup_failed");
    process.exitCode = error instanceof ConfigError ? EXIT_CONFIG : 1;
  });
  process.exit();
}
