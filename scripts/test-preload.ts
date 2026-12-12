import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

// On macOS /usr/bin/git is an xcrun shim that costs ~10 ms per spawn; tests spawn git thousands of times, so put the real binary first.
function realGit(): string | null {
  try {
    const found = Bun.spawnSync(["xcrun", "-f", "git"], { stdout: "pipe", stderr: "ignore" });
    const path = found.success ? found.stdout.toString().trim() : "";
    return path && path !== "/usr/bin/git" ? path : null;
  } catch {
    return null;
  }
}

const gitPath = Bun.which("git") === "/usr/bin/git" ? realGit() : null;
if (gitPath) {
  const bin = join(tmpdir(), `pa-test-bin-${userInfo().uid}-${Bun.hash(gitPath).toString(16)}`);
  mkdirSync(bin, { recursive: true });
  // A private link renamed into place, so parallel runs never race on creating it.
  const temp = join(bin, `git.${process.pid}`);
  symlinkSync(gitPath, temp);
  renameSync(temp, join(bin, "git"));
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
}
