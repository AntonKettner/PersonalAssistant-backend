import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { releaseLock, tryAcquireLock } from "../src/lock";

const lockModulePath = resolve(import.meta.dir, "../src/lock.ts");

function runChildTryLock(lockPath: string): { status: number; acquired: boolean } {
  const script = `
    import { tryAcquireLock, releaseLock } from ${JSON.stringify(lockModulePath)};
    const fd = tryAcquireLock(process.argv[1]);
    console.log(fd === null ? "REFUSED" : "ACQUIRED");
    if (fd !== null) releaseLock(fd);
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script, lockPath]);
  return {
    status: proc.exitCode,
    acquired: proc.stdout.toString().trim() === "ACQUIRED",
  };
}

describe("packages/shared flock process lock", () => {
  test("refuses second process while held, releases on SIGKILL, and is not inherited by spawned child", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pa-lock-"));
    const lockPath = join(tmp, "backend.lock");
    let sleeperPid = 0;

    try {
      // Case 1 & 3 setup: holder acquires lock and spawns a long-lived child before SIGKILL.
      const holderScript = `
        import { tryAcquireLock } from ${JSON.stringify(lockModulePath)};
        const fd = tryAcquireLock(process.argv[1]);
        if (fd === null) process.exit(2);
        const sleeper = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
        console.log(String(sleeper.pid));
        await new Promise(() => {});
      `;
      const holder = Bun.spawn([process.execPath, "-e", holderScript, lockPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = holder.stdout.getReader();
      const firstChunk = await reader.read();
      sleeperPid = Number(new TextDecoder().decode(firstChunk.value).trim());
      expect(sleeperPid).toBeGreaterThan(0);

      // 1. Second process is refused while holder holds the lock.
      const whileHeld = runChildTryLock(lockPath);
      expect(whileHeld.status).toBe(0);
      expect(whileHeld.acquired).toBe(false);

      // 2 & 3. Kill holder with SIGKILL while spawned child remains alive -> lock immediately released.
      holder.kill(9);
      await holder.exited;

      let sleeperAlive = false;
      try {
        process.kill(sleeperPid, 0);
        sleeperAlive = true;
      } catch {
        sleeperAlive = false;
      }
      expect(sleeperAlive).toBe(true);

      const afterSigkill = runChildTryLock(lockPath);
      expect(afterSigkill.status).toBe(0);
      expect(afterSigkill.acquired).toBe(true);

      // Direct acquisition and release work cleanly after child exits.
      const fd = tryAcquireLock(lockPath);
      expect(fd).not.toBeNull();
      if (fd !== null) {
        releaseLock(fd);
      }
    } finally {
      if (sleeperPid > 0) {
        try {
          process.kill(sleeperPid, 9);
        } catch {
          // ignore already exited child
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
