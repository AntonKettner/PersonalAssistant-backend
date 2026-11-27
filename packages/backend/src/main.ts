import { fchmodSync, ftruncateSync, lstatSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { releaseLock, tryAcquireLock } from "@pa/shared/lock";
import { createProviderRunner } from "./core/providers";
import { isMissing, pruneBackups, resolveSafePath } from "./core/safety";
import { loadSettings, privateDir, resolveRuntimeDirs } from "./core/settings";
import { openState } from "./core/state";
import { createOpenWhisprReader } from "./ingest/openwhispr/db";
import { createOpenWhisprWatcher } from "./ingest/openwhispr/watcher";

const log = (error: string) => process.stderr.write(`${JSON.stringify({ error })}\n`);

async function loginEnv(stateDir: string, signal: AbortSignal) {
  const baseEnv = { ...process.env, PA_STATE_DIR: stateDir };
  const shell = process.env.SHELL;
  if (!shell) return baseEnv;
  try {
    const child = Bun.spawn({
      cmd: [shell, "-lc", 'printf "\\n__PA_PATH__%s__PA_END__\\n" "$PATH"'],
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

async function main() {
  const dirs = resolveRuntimeDirs();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (process.env.PA_SUPERVISED === "1") {
    void (async () => {
      const reader = Bun.stdin.stream().getReader();
      while (!(await reader.read()).done) continue;
      stop();
      setTimeout(() => process.exit(0), 1000).unref();
    })();
  }
  let lock: number | null = null;
  let state: ReturnType<typeof openState> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    privateDir(dirs.stateDir);
    const lockPath = join(dirs.stateDir, "backend.lock");
    const lockStat = lstatSync(lockPath, { throwIfNoEntry: false });
    if (lockStat && !lockStat.isFile()) throw new Error("Invalid lock file");
    const deadline = performance.now() + 2000;
    do {
      if (shutdown.signal.aborted) return;
      lock = tryAcquireLock(lockPath);
      if (lock !== null) break;
      await Bun.sleep(100);
    } while (performance.now() < deadline);
    if (lock === null) {
      let pid: number | null = null;
      try {
        const stored = Number(readFileSync(lockPath, "utf8"));
        if (Number.isSafeInteger(stored) && stored > 0) pid = stored;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      process.stderr.write(`${JSON.stringify({ error: "already_running", pid })}\n`);
      process.exitCode = process.env.PA_SUPERVISED === "1" ? 2 : 1;
      return;
    }
    fchmodSync(lock, 0o600);
    ftruncateSync(lock, 0);
    writeSync(lock, String(process.pid));
    state = openState(dirs.stateDir);
    const settings = loadSettings(dirs, () => log("settings.invalid"));
    settings.watch(shutdown.signal);
    const { config } = settings.get();
    for (const name of ["inbox", "backups", "logs"]) {
      privateDir(resolveSafePath(join(dirs.stateDir, name), dirs.stateDir, [dirs.stateDir]));
    }
    pruneBackups(join(dirs.stateDir, "backups"));
    const baseEnv = await loginEnv(dirs.stateDir, shutdown.signal);
    const providers = createProviderRunner({ db: state, config: () => settings.get().config, baseEnv, signal: shutdown.signal });
    const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => settings.get().routes.routes, homeDir: dirs.homeDir, log });
    const watcher = createOpenWhisprWatcher({ db: state, settings: settings.get, read, providers, ...dirs, signal: shutdown.signal, log });
    const poll = () => {
      try {
        watcher.poll();
      } catch {
        log("openwhispr.poll");
      }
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
    state?.close();
    if (lock !== null) releaseLock(lock);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  await main().catch(() => {
    log("startup_failed");
    process.exitCode = 1;
  });
  process.exit();
}
