import { chmodSync, mkdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { loadValidated, resolveRuntimeDirs, type RuntimeDirs } from "@pa/shared/paths";
import { parse, stringify } from "yaml";
import { atomicWrite, readText } from "./safety";
import { type Notify } from "./state";

export type Settings = ReturnType<typeof loadValidated>;
export { resolveRuntimeDirs, type RuntimeDirs };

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

const digest = (value: unknown) => Bun.CryptoHasher.hash("sha256", JSON.stringify(value), "hex");

function readFile(path: string, name: string, fallback: unknown) {
  const text = readText(path);
  return { text, raw: text === undefined ? fallback : parseSettingsFile(text, name) };
}

export function loadSettings(dirs: Pick<RuntimeDirs, "configDir" | "stateDir" | "homeDir">, onInvalid: () => void = () => {}, notify?: Notify) {
  privateDir(dirs.configDir);
  const configPath = join(dirs.configDir, "config.yaml");
  const routesPath = join(dirs.configDir, "routes.yaml");
  const readConfigFile = () => readFile(configPath, "config.yaml", { version: 1 });
  const readRoutesFile = () => readFile(routesPath, "routes.yaml", { version: 1, routes: [] });
  const read = () => {
    const config = readConfigFile();
    const routes = readRoutesFile();
    return { configText: config.text, routesText: routes.text, rawConfig: config.raw, settings: loadValidated(config.raw, routes.raw, dirs.homeDir) };
  };

  let disk = read();
  let current = disk.settings;
  const writeRoutes = (candidate: Settings, config = { text: disk.configText, raw: disk.rawConfig }) => {
    const text = stringify(candidate.routes);
    const validated = loadValidated(config.raw, parseSettingsFile(text, "routes.yaml"), dirs.homeDir);
    atomicWrite(routesPath, text);
    disk = { configText: config.text, routesText: text, rawConfig: config.raw, settings: validated };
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
  const reloadForWrite = (replacesInvalid: boolean) => {
    try {
      reloadNow();
    } catch (error) {
      if (!replacesInvalid) throw error;
    }
  };
  chmodSync(configPath, 0o600);
  chmodSync(routesPath, 0o600);

  let hashes = { config: digest(current.config), routes: digest(current.routes) };
  const commit = (next: Settings) => {
    const previous = hashes;
    current = next;
    hashes = { config: digest(next.config), routes: digest(next.routes) };
    if (hashes.config !== previous.config) notify?.({ type: "config.updated" });
    if (hashes.routes !== previous.routes) notify?.({ type: "routes.updated", etag: hashes.routes });
    return current;
  };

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
    return commit(next.settings);
  };

  const writeConfig = (rawConfig: unknown) => {
    const routes = readRoutesFile();
    const validated = loadValidated(rawConfig, routes.raw, dirs.homeDir);
    const text = stringify(rawConfig);
    atomicWrite(configPath, text);
    disk = { configText: text, routesText: routes.text, rawConfig, settings: validated };
    return commit(validated);
  };

  return {
    get: () => current,
    etag: () => hashes.routes,
    reload: () => serialize(() => {
      try {
        return reloadNow();
      } catch {
        onInvalid();
        return current;
      }
    }),
    updateRoutes(
      prepare: (validate: (routes: unknown) => Settings) => Settings,
      replacesInvalid = false,
      beforePublish?: (next: Settings, previous: Settings) => void,
      hooks?: { beforeWrite?: (next: Settings, previous: Settings) => void; onRollback?: () => void },
    ) {
      return serialize(() => {
        reloadForWrite(replacesInvalid);
        const config = readConfigFile();
        const previousDisk = disk;
        const previous = current;
        const candidate = prepare((routes) => loadValidated(config.raw, routes, dirs.homeDir));
        if (candidate === current) return current;
        hooks?.beforeWrite?.(candidate, previous);
        let written: Settings;
        try {
          written = writeRoutes(candidate, config);
        } catch (error) {
          try {
            hooks?.onRollback?.();
          } catch {
            // Rollback cleanup must not mask the write error.
          }
          throw error;
        }
        if (beforePublish) {
          try {
            beforePublish(written, previous);
          } catch (error) {
            let restored = false;
            try {
              if (previousDisk.routesText !== undefined) atomicWrite(routesPath, previousDisk.routesText);
              else rmSync(routesPath, { force: true });
              disk = previousDisk;
              restored = true;
            } catch {
              // Rollback I/O must not mask the beforePublish error.
            }
            if (restored) {
              try {
                hooks?.onRollback?.();
              } catch {
                // Rollback cleanup must not mask the beforePublish error.
              }
            } else {
              try {
                commit(written);
              } catch {
                // Rollback publish must not mask the beforePublish error.
              }
            }
            throw error;
          }
        }
        return commit(written);
      });
    },
    updateConfig(rawConfig: unknown) {
      return serialize(() => {
        reloadForWrite(true);
        return writeConfig(rawConfig);
      });
    },
    patchConfig(patch: (raw: Record<string, unknown>) => Record<string, unknown>) {
      return serialize(() => {
        reloadForWrite(true);
        const raw = readConfigFile().raw;
        return writeConfig(patch(typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { ...raw } : { version: 1 }));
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
