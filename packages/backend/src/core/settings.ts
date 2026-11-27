import { chmodSync, mkdirSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome, loadValidated } from "@pa/shared/paths";
import { parse, stringify } from "yaml";
import { atomicWrite, readText } from "./safety";

export type Settings = ReturnType<typeof loadValidated>;
export type RuntimeDirs = ReturnType<typeof resolveRuntimeDirs>;

export function resolveRuntimeDirs(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()) {
  const configDir = expandHome(env.PA_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homeDir, ".config"), "personal-assistant"), homeDir);
  const stateDir = expandHome(env.PA_STATE_DIR || join(env.XDG_STATE_HOME || join(homeDir, ".local", "state"), "personal-assistant"), homeDir);
  return { configDir, stateDir, homeDir };
}

export function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function parseSettingsFile(text: string, name: string): unknown {
  try {
    return parse(text);
  } catch {
    throw new Error(`Invalid ${name}`);
  }
}

export function loadSettings(dirs: RuntimeDirs, onInvalid: () => void = () => {}) {
  privateDir(dirs.configDir);
  const configPath = join(dirs.configDir, "config.yaml");
  const routesPath = join(dirs.configDir, "routes.yaml");
  const read = () => {
    const configText = readText(configPath);
    const routesText = readText(routesPath);
    const rawConfig = configText === undefined ? { version: 1 } : parseSettingsFile(configText, "config.yaml");
    const rawRoutes = routesText === undefined ? { version: 1, routes: [] } : parseSettingsFile(routesText, "routes.yaml");
    return { configText, routesText, rawConfig, settings: loadValidated(rawConfig, rawRoutes, dirs.homeDir) };
  };

  let disk = read();
  let current = disk.settings;
  const writeRoutes = (candidate: Settings) => {
    const text = stringify(candidate.routes);
    const validated = loadValidated(disk.rawConfig, parseSettingsFile(text, "routes.yaml"), dirs.homeDir);
    atomicWrite(routesPath, text);
    disk = { ...disk, routesText: text };
    return validated;
  };

  if (disk.routesText === undefined) {
    current = writeRoutes(loadValidated(disk.rawConfig, {
      version: 1,
      routes: [{ id: "personal", name: "Personal", root_path: join(current.config.roots.privat, "Personal"), tags: ["personal"] }],
    }, dirs.homeDir));
  }
  if (disk.configText === undefined) {
    const text = stringify({ version: 1 });
    atomicWrite(configPath, text);
    disk = { ...disk, configText: text };
  }
  chmodSync(configPath, 0o600);
  chmodSync(routesPath, 0o600);

  let tail = Promise.resolve();
  const serialize = <T>(work: () => T): Promise<T> => {
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    return result;
  };
  const reloadNow = () => {
    const next = read();
    if (next.configText === disk.configText && next.routesText === disk.routesText) return current;
    disk = next;
    current = next.settings;
    return current;
  };

  return {
    get: () => current,
    reload: () => serialize(() => {
      try {
        return reloadNow();
      } catch {
        onInvalid();
        return current;
      }
    }),
    updateRoutes(prepare: (validate: (routes: unknown) => Settings) => Settings) {
      return serialize(() => {
        reloadNow();
        current = writeRoutes(prepare((routes) => loadValidated(disk.rawConfig, routes, dirs.homeDir)));
        return current;
      });
    },
    watch(signal: AbortSignal) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watcher = watch(dirs.configDir, { signal }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => void this.reload(), 200);
      });
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      return watcher;
    },
  };
}

export type SettingsStore = ReturnType<typeof loadSettings>;
