import { tmpdir } from "node:os";
import { type Options, query as sdkQuery, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { buildChildEnv, buildProviderEnv, type ProviderLimits, type UsageLimitsResponse } from "@pa/shared";
import { streamLines } from "./scan";
import { claudeUsageResponseToLimits, codexRateLimitsToLimits, geminiUsageToLimits, unavailable } from "./limitsMappers";

export const LIMITS_CACHE_MS = 60_000;
export const PROBE_TIMEOUT_MS = 15_000;
const USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";

type QueryHandle = { initializationResult?: () => Promise<unknown> } & Record<string, unknown>;
export type ClaudeQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => unknown;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  })]).finally(() => clearTimeout(timer));
}

// Asks the claude CLI for its plan windows without sending a prompt; the CLI keeps its own credentials.
export async function probeClaudeUsage(input: { cliPath: string; baseEnv: Record<string, string | undefined>; timeoutMs?: number; query?: ClaudeQuery }) {
  const abort = new AbortController();
  const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
  })();
  const env = { ...buildProviderEnv({ baseEnv: input.baseEnv, suppressTalkback: true }), ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_AUTO_CONNECT_IDE: "0" };
  try {
    const handle = (input.query ?? sdkQuery)({
      prompt,
      options: {
        pathToClaudeCodeExecutable: input.cliPath, abortController: abort, persistSession: false, settingSources: [],
        settings: { disableAllHooks: true }, allowedTools: [], mcpServers: {}, strictMcpConfig: true, env, stderr: () => {},
      },
    }) as QueryHandle;
    const usage = handle[USAGE_METHOD];
    if (typeof usage !== "function") return "unsupported";
    const response: unknown = await withTimeout(Promise.resolve(usage.call(handle, { skipBehaviors: true })), input.timeoutMs ?? PROBE_TIMEOUT_MS);
    return response;
  } finally {
    abort.abort();
  }
}

// Reads Codex plan windows via `codex app-server` JSON-RPC (`account/rateLimits/read`), then terminates the server.
export async function probeCodexRateLimits(input: { cliPath: string; baseEnv: Record<string, string | undefined>; version: string; timeoutMs?: number }) {
  const child = Bun.spawn([input.cliPath, "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: buildChildEnv(input.baseEnv) });
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "personal-assistant", title: "Personal Assistant", version: input.version }, capabilities: { experimentalApi: true } } });
    const read = (async () => {
      let initialized = false;
      for await (const raw of streamLines(child.stdout)) {
        const line = raw.trim();
        let message: { id?: unknown; result?: unknown; error?: unknown };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1 && !initialized) {
          if (message.error) throw new Error("initialize failed");
          initialized = true;
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read", params: null });
        } else if (message.id === 2) {
          if (message.error) throw new Error("rateLimits/read failed");
          return message.result;
        }
      }
      throw new Error("codex app-server closed");
    })();
    return await withTimeout(read, input.timeoutMs ?? PROBE_TIMEOUT_MS);
  } finally {
    child.kill("SIGKILL");
  }
}

export const GEMINI_PROBE_TIMEOUT_MS = 8_000;
const GEMINI_MAX_OUTPUT_BYTES = 256 * 1024;
const AGY_PRINT_USAGE_SINCE = [1, 1, 11] as const;
const agyVersions = new Map<string, true>();

// Runs one command under a deadline, keeping at most maxBytes of stdout; the timeout kills it and stops reading.
async function runCapped(argv: string[], env: Record<string, string>, deadline: number) {
  const child = Bun.spawn(argv, { cwd: tmpdir(), stdin: "ignore", stdout: "pipe", stderr: "ignore", env });
  const reader = child.stdout.getReader();
  const read = (async () => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > GEMINI_MAX_OUTPUT_BYTES) throw new Error("output too large");
      chunks.push(chunk.value);
    }
    return { stdout: Buffer.concat(chunks).toString("utf8"), exitCode: await child.exited };
  })();
  read.catch(() => {});
  try {
    return await withTimeout(read, Math.max(0, deadline - Date.now()));
  } finally {
    child.kill("SIGKILL");
    void reader.cancel().catch(() => {});
  }
}

function lastJsonLine(stdout: string): Record<string, unknown> | undefined {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {}
  }
}

// Older agy builds would send "/usage" to the model, so the version must prove print-mode /usage before it runs.
async function agyAnswersUsage(cliPath: string, env: Record<string, string>, deadline: number): Promise<boolean> {
  const known = agyVersions.get(cliPath);
  if (known !== undefined) return known;
  const { stdout, exitCode } = await runCapped([cliPath, "--version"], env, deadline);
  const match = exitCode === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(stdout) : null;
  const parts = match ? match.slice(1, 4).map(Number) : [];
  const index = parts.findIndex((part, i) => part !== AGY_PRINT_USAGE_SINCE[i]);
  const supported = parts.length === 3 && (index === -1 || (parts[index] ?? 0) > (AGY_PRINT_USAGE_SINCE[index] ?? 0));
  if (supported) agyVersions.set(cliPath, true);
  return supported;
}

// Runs agy's read-only /usage command in print mode, which answers from the account without a model turn.
export async function probeGeminiUsage(input: { cliPath: string; baseEnv: Record<string, string | undefined>; timeoutMs?: number }) {
  const deadline = Date.now() + (input.timeoutMs ?? GEMINI_PROBE_TIMEOUT_MS);
  const env = { ...buildChildEnv(input.baseEnv), AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  if (!(await agyAnswersUsage(input.cliPath, env, deadline))) return "unsupported";
  const { stdout, exitCode } = await runCapped([input.cliPath, "-p", "/usage", "--output-format", "json"], env, deadline);
  const body = lastJsonLine(stdout);
  const command = body?.command;
  const usage = typeof command === "object" && command !== null ? command as { name?: unknown; data?: unknown } : undefined;
  if (exitCode !== 0 || body?.status !== "SUCCESS" || body.num_turns !== 0 || usage?.name !== "usage") throw new Error("no usage command result");
  return usage.data;
}

export function createUsageLimits(options: {
  enabled: () => boolean;
  claudeCli: () => string | null;
  codexCli: () => string | null;
  geminiCli: () => string | null;
  baseEnv: Record<string, string | undefined>;
  version: string;
  probeClaude?: typeof probeClaudeUsage;
  probeCodex?: typeof probeCodexRateLimits;
  probeGemini?: typeof probeGeminiUsage;
  now?: () => number;
}) {
  const { now = Date.now, probeClaude = probeClaudeUsage, probeCodex = probeCodexRateLimits, probeGemini = probeGeminiUsage } = options;
  let cache: { at: number; value: UsageLimitsResponse } | undefined;
  let inflight: Promise<UsageLimitsResponse> | undefined;

  async function claude(checkedAt: string): Promise<ProviderLimits> {
    const cliPath = options.claudeCli();
    if (!cliPath) return unavailable("claude", checkedAt, "cliNotFound");
    try {
      const response = await probeClaude({ cliPath, baseEnv: options.baseEnv });
      return response === "unsupported" ? unavailable("claude", checkedAt, "unsupported") : claudeUsageResponseToLimits(response, checkedAt);
    } catch {
      return unavailable("claude", checkedAt, "probeFailed");
    }
  }

  async function codex(checkedAt: string): Promise<ProviderLimits> {
    const cliPath = options.codexCli();
    if (!cliPath) return unavailable("codex", checkedAt, "cliNotFound");
    try {
      return codexRateLimitsToLimits(await probeCodex({ cliPath, baseEnv: options.baseEnv, version: options.version }), checkedAt);
    } catch {
      return unavailable("codex", checkedAt, "probeFailed");
    }
  }

  async function gemini(checkedAt: string): Promise<ProviderLimits> {
    const cliPath = options.geminiCli();
    if (!cliPath) return unavailable("gemini", checkedAt, "cliNotFound");
    try {
      const response = await probeGemini({ cliPath, baseEnv: options.baseEnv });
      return response === "unsupported" ? unavailable("gemini", checkedAt, "unsupported") : geminiUsageToLimits(response, checkedAt);
    } catch {
      return unavailable("gemini", checkedAt, "probeFailed");
    }
  }

  // Callers must check `enabled()` first; this re-checks so a disabled toggle never spawns a probe.
  async function read(): Promise<UsageLimitsResponse | null> {
    if (!options.enabled()) return null;
    if (cache && now() - cache.at < LIMITS_CACHE_MS) return cache.value;
    inflight ??= (async () => {
      const checkedAt = new Date(now()).toISOString();
      const value = { providers: await Promise.all([claude(checkedAt), codex(checkedAt), gemini(checkedAt)]) };
      cache = { at: now(), value };
      return value;
    })().finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  return { read, clear: () => { cache = undefined; } };
}

export type UsageLimits = ReturnType<typeof createUsageLimits>;
