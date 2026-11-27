import fs from "node:fs";
import { dlopen, FFIType } from "bun:ffi";

export const LOCK_EX_NB = 6; // macOS LOCK_EX (2) | LOCK_NB (4)

const libSystem = dlopen("libSystem.B.dylib", {
  flock: {
    args: [FFIType.i32, FFIType.i32],
    returns: FFIType.i32,
  },
});

// Acquires a non-blocking exclusive kernel flock on lockPath; returns the open fd or null if held.
export function tryAcquireLock(lockPath: string): number | null {
  const fd = fs.openSync(lockPath, "a", 0o600);
  if (libSystem.symbols.flock(fd, LOCK_EX_NB) === 0) {
    return fd;
  }
  fs.closeSync(fd);
  return null;
}

export function releaseLock(fd: number): void {
  fs.closeSync(fd);
}
