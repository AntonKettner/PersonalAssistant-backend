import { T3SendAckSchema, T3StartAckSchema, T3ThreadRowSchema, T3ThreadShowSchema, type T3ThreadRow, type T3ThreadShow } from "@pa/shared";
import { z } from "zod";

export const T3_MAX_CONCURRENT = 2;
export const T3_READ_TIMEOUT_MS = 8000;
export const T3_WRITE_TIMEOUT_MS = 10_000;
const NOT_RUNNING = /No running T3 Code server|not running/i;
const UNREACHABLE = /unreachable|disconnect|ECONNRESET|socket hang up|closed/i;

export type T3FailureKind = "unavailable" | "not_running" | "failed" | "timeout" | "malformed" | "sandboxed";
export const SANDBOX_T3_MESSAGE = "This is a Free-Run sandbox: it never changes T3 Code";
// A sandboxed backend (Free-Run) only reads T3; every write is refused before a process starts.
export const t3WritesBlocked = (env: Record<string, string | undefined> = process.env) => env.PA_SANDBOX_ROOT !== undefined;

// `submitted` is true once the message may have reached T3 (timeouts, disconnects and malformed acks after the write).
export class T3Error extends Error {
  constructor(readonly kind: T3FailureKind, readonly submitted: boolean, message: string) {
    super(message);
  }
}

type RunResult = { code: number | null; stdout: string; stderr: string; aborted: boolean };

function semaphore(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    // A finished caller hands its slot straight to the next waiter, so no newcomer can slip in between.
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

// New threads pin a model; without one T3 falls back to its own default, which may be another provider.
export const DEFAULT_T3_PROVIDER = "claudeAgent";
export const DEFAULT_T3_MODEL = "claude-opus-5-5";

export function createT3Cli(options: {
  cli: () => string | null;
  baseDir?: () => string | undefined;
  model?: () => { t3_provider?: string; t3_model?: string } | undefined;
  env: () => Record<string, string>;
  readTimeoutMs?: number;
}) {
  const limit = semaphore(T3_MAX_CONCURRENT);
  // Background readers share one slot, so a voice command always finds the other one free.
  const backgroundLimit = semaphore(1);
  const readTimeout = options.readTimeoutMs ?? T3_READ_TIMEOUT_MS;

  async function run(args: string[], input: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<RunResult> {
    const cli = options.cli();
    if (!cli) throw new T3Error("unavailable", false, "t3 CLI not found");
    return limit(async () => {
      if (signal?.aborted) throw new T3Error("timeout", false, "Timed out before calling T3");
      const baseDir = options.baseDir?.();
      let child: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
      try {
        child = Bun.spawn([cli, ...args, ...(baseDir ? ["--base-dir", baseDir] : [])], {
          stdin: "pipe", stdout: "pipe", stderr: "pipe", env: options.env(),
        });
      } catch {
        throw new T3Error("unavailable", false, "t3 CLI could not be started");
      }
      let aborted = false;
      const kill = () => {
        aborted = true;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(kill, timeoutMs);
      signal?.addEventListener("abort", kill, { once: true });
      try {
        if (input !== undefined) child.stdin.write(input);
        await child.stdin.end();
      } catch {
        aborted ||= child.exitCode !== null;
      }
      try {
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { code, stdout, stderr, aborted };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
      }
    });
  }

  function assertWritable() {
    if (t3WritesBlocked()) throw new T3Error("sandboxed", false, SANDBOX_T3_MESSAGE);
  }

  function parse<T>(schema: z.ZodType<T>, result: RunResult, submitting: boolean): T {
    if (result.aborted) throw new T3Error("timeout", submitting, "T3 did not answer in time");
    if (result.code !== 0) {
      if (NOT_RUNNING.test(result.stderr)) throw new T3Error("not_running", false, "T3 Code is not running");
      if (UNREACHABLE.test(result.stderr)) throw new T3Error("failed", submitting, "T3 Code connection was lost");
      throw new T3Error("failed", false, result.stderr.trim().split("\n").at(-1)?.slice(0, 300) || `t3 exited with ${result.code}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      throw new T3Error("malformed", submitting, "T3 sent unreadable JSON");
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new T3Error("malformed", submitting, "T3 sent an unexpected answer");
    return parsed.data;
  }

  return {
    background: <T>(work: () => Promise<T>): Promise<T> => backgroundLimit(work),
    async listThreads(projectId: string, signal?: AbortSignal): Promise<T3ThreadRow[]> {
      return parse(z.array(T3ThreadRowSchema), await run(["thread", "list", "--project", projectId, "--json"], undefined, readTimeout, signal), false);
    },
    async showThread(threadId: string, messages = 50, signal?: AbortSignal): Promise<T3ThreadShow> {
      return parse(T3ThreadShowSchema, await run(["thread", "show", threadId, "--messages", String(messages), "--json"], undefined, readTimeout, signal), false);
    },
    async send(threadId: string, text: string, signal?: AbortSignal, timeoutMs = T3_WRITE_TIMEOUT_MS) {
      assertWritable();
      return parse(T3SendAckSchema, await run(["thread", "send", threadId, "-", "--json"], text, timeoutMs, signal), true);
    },
    async start(projectId: string, text: string, signal?: AbortSignal, timeoutMs = T3_WRITE_TIMEOUT_MS) {
      assertWritable();
      const pick = options.model?.();
      const provider = pick?.t3_provider ?? DEFAULT_T3_PROVIDER;
      const model = pick?.t3_model ?? DEFAULT_T3_MODEL;
      const args = ["thread", "start", projectId, "-", "--provider", provider, "--model", model, "--json"];
      return parse(T3StartAckSchema, await run(args, text, timeoutMs, signal), true);
    },
    async addProject(root: string, signal?: AbortSignal): Promise<void> {
      assertWritable();
      const result = await run(["project", "add", root], undefined, readTimeout, signal);
      if (result.aborted) throw new T3Error("timeout", false, "T3 did not answer in time");
      if (result.code !== 0) throw new T3Error(NOT_RUNNING.test(result.stderr) ? "not_running" : "failed", false, "t3 project add failed");
    },
  };
}

export type T3Cli = ReturnType<typeof createT3Cli>;
