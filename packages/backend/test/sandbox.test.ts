import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSandboxed, sandboxRoots, SandboxViolationError } from "@pa/shared/paths";

const safety = join(import.meta.dir, "../src/core/safety.ts");
const paths = join(import.meta.dir, "../../shared/src/paths.ts");

function layout() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pa-sandbox-")));
  const dirs = {
    base,
    real: join(base, "real", "project"),
    sandbox: join(base, "state", "sandbox"),
    state: join(base, "state"),
    config: join(base, "config"),
  };
  for (const dir of [dirs.real, dirs.sandbox, dirs.config]) mkdirSync(dir, { recursive: true });
  return dirs;
}

// Runs each write in a fresh backend process, so the guard sees exactly the env a supervised backend gets.
function attempt(code: string, env: Record<string, string>): string {
  const script = `import { atomicWrite, appendGitExclude } from ${JSON.stringify(safety)};
import { assertConfinedPath } from ${JSON.stringify(paths)};
try { ${code}; console.log("ok"); } catch (error) { console.log(error.constructor.name); }`;
  const run = Bun.spawnSync({ cmd: [process.execPath, "-e", script], env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } });
  return run.stdout.toString().trim();
}

describe("sandboxed backend", () => {
  test("without PA_SANDBOX_ROOT nothing is restricted", () => {
    expect(sandboxRoots({})).toBeNull();
    expect(() => assertSandboxed("/anywhere/at/all", {})).not.toThrow();
  });

  test("allows the sandbox, state and config dirs and rejects real paths", () => {
    const dirs = layout();
    const env = { PA_SANDBOX_ROOT: dirs.sandbox, PA_STATE_DIR: dirs.state, PA_CONFIG_DIR: dirs.config };
    expect(() => assertSandboxed(join(dirs.sandbox, "p", ".todos", "README.md"), env)).not.toThrow();
    expect(() => assertSandboxed(join(dirs.state, "state.db"), env)).not.toThrow();
    expect(() => assertSandboxed(join(dirs.config, "routes.yaml"), env)).not.toThrow();
    expect(() => assertSandboxed(join(dirs.real, ".todos", "README.md"), env)).toThrow(SandboxViolationError);
    expect(() => assertSandboxed(`${dirs.config}-other/x`, env)).toThrow(SandboxViolationError);
    expect(() => assertSandboxed(join(dirs.sandbox, "x"), { PA_SANDBOX_ROOT: "relative/dir" })).toThrow(SandboxViolationError);
    rmSync(dirs.base, { recursive: true, force: true });
  });

  test("a sandboxed backend refuses project writes outside the sandbox", () => {
    const dirs = layout();
    const env = { PA_SANDBOX_ROOT: dirs.sandbox, PA_STATE_DIR: dirs.state, PA_CONFIG_DIR: dirs.config };
    const realFile = join(dirs.real, ".todos", "README.md");
    const mirrorFile = join(dirs.sandbox, "project", ".todos", "README.md");
    Bun.spawnSync({ cmd: ["git", "init", "-q", dirs.real] });

    expect(attempt(`atomicWrite(${JSON.stringify(realFile)}, "x")`, env)).toBe("SandboxViolationError");
    expect(attempt(`assertConfinedPath(${JSON.stringify(realFile)}, ${JSON.stringify(dirs.real)}, [${JSON.stringify(dirs.base)}])`, env))
      .toBe("SandboxViolationError");
    expect(attempt(`appendGitExclude(${JSON.stringify(dirs.real)}, ".meetings")`, env)).toBe("SandboxViolationError");
    expect(existsSync(realFile)).toBe(false);
    expect(readFileSync(join(dirs.real, ".git", "info", "exclude"), "utf8")).not.toContain(".meetings");

    expect(attempt(`atomicWrite(${JSON.stringify(mirrorFile)}, "x")`, env)).toBe("ok");
    expect(readFileSync(mirrorFile, "utf8")).toBe("x");
    rmSync(dirs.base, { recursive: true, force: true });
  });

  test("production (no sandbox) writes real project paths exactly as before", () => {
    const dirs = layout();
    const realFile = join(dirs.real, ".todos", "README.md");
    expect(attempt(`atomicWrite(${JSON.stringify(realFile)}, "x")`, {})).toBe("ok");
    expect(attempt(`assertConfinedPath(${JSON.stringify(realFile)}, ${JSON.stringify(dirs.real)}, [${JSON.stringify(dirs.base)}])`, {})).toBe("ok");
    expect(readFileSync(realFile, "utf8")).toBe("x");
    rmSync(dirs.base, { recursive: true, force: true });
  });
});
