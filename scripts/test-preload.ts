import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

// On macOS /usr/bin/git is an xcrun shim that costs ~10 ms per spawn; tests spawn git thousands of times, so put the real binary first.
const real = Bun.spawnSync(["xcrun", "-f", "git"], { stdout: "pipe", stderr: "ignore" });
const gitPath = real.success ? real.stdout.toString().trim() : "";
if (gitPath && gitPath !== "/usr/bin/git") {
  const bin = join(tmpdir(), `pa-test-bin-${userInfo().uid}`);
  mkdirSync(bin, { recursive: true });
  if (!existsSync(join(bin, "git"))) symlinkSync(gitPath, join(bin, "git"));
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
}
