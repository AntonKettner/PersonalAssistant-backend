import { type Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildProviderEnv, getUntrustedProviders, PROVIDER_RUNS_RETENTION_MS, type AppConfig, type ProviderErrorKind, type ProviderId, type ProviderRunStatus, type TaskKind, type UsageFeature } from "@pa/shared";
import { z } from "zod";
import { type Notify } from "./state";

export class ProviderError extends Error {
  constructor(readonly kind: ProviderErrorKind | "timeout" | "cooldown" | "cancelled", readonly retryAt?: number, message: string = kind) {
    super(message);
  }
}

export type Complete = <T>(task: TaskKind, prompt: string, schema: z.ZodType<T>, deadlineMs: number, feature: UsageFeature, signal?: AbortSignal) =>
  Promise<{ data: T; providerId: ProviderId; model: string }>;

export function resolveCli(cli: string, path?: string): string | null {
  if (cli.includes("/")) return existsSync(resolve(cli)) ? resolve(cli) : null;
  return Bun.which(cli, path === undefined ? {} : { PATH: path });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const Envelope = z.looseObject({
  is_error: z.unknown().optional(),
  structured_output: z.unknown().optional(),
  response: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  status: z.unknown().optional(),
  code: z.unknown().optional(),
  type: z.unknown().optional(),
});

function structuredError(value: unknown): ProviderErrorKind | undefined {
  const envelope = Envelope.safeParse(value);
  if (!envelope.success) return;
  const detail = Envelope.safeParse(envelope.data.error);
  const codes = [envelope.data.status, envelope.data.code, detail.data?.status, detail.data?.code, detail.data?.type]
    .map((code) => typeof code === "number" ? String(code) : code);
  const quota = ["429", "RESOURCE_EXHAUSTED", "rate_limit_error", "rate_limit_exceeded", "insufficient_quota", "quota"];
  const transient = ["408", "500", "502", "503", "504", "529", "UNAVAILABLE", "overloaded_error", "transient"];
  if (codes.some((code) => typeof code === "string" && quota.includes(code))) return "quota";
  if (codes.some((code) => typeof code === "string" && transient.includes(code))) return "transient";
}

function extractResult(provider: ProviderId, stdout: string, stderr: string, output: string | undefined, exitCode: number): unknown {
  const parsed = parseJson(stdout);
  const envelope = Envelope.safeParse(parsed);
  if (provider === "anthropic" && envelope.data?.is_error === true) throw new ProviderError("invalid_output");
  const kind = structuredError(parsed) ?? structuredError(parseJson(stderr));
  if (kind) throw new ProviderError(kind);
  if (exitCode !== 0) throw new ProviderError("unavailable");
  if (provider === "codex") {
    const data = output === undefined ? undefined : parseJson(output);
    if (data === undefined) throw new ProviderError("unavailable");
    return data;
  }
  const preferred = provider === "google" ? envelope.data?.response : envelope.data?.structured_output;
  const data = preferred === undefined ? envelope.data?.result : preferred;
  if (data === undefined) throw new ProviderError("unavailable");
  if (typeof data !== "string") return data;
  const value = parseJson(data);
  return value === undefined ? data : value;
}

const count = z.number().int().nonnegative();
const Usage = z.object({ usage: z.object({ input_tokens: count, output_tokens: count,
  cache_read_input_tokens: count.optional(), cache_creation_input_tokens: count.optional() }) });
type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

// Token counts from a Claude JSON envelope; other CLIs report none in their output.
function tokensOf(provider: ProviderId, stdout: string): Tokens | null {
  const parsed = provider === "anthropic" ? Usage.safeParse(parseJson(stdout)) : undefined;
  if (!parsed?.success) return null;
  const { usage } = parsed.data;
  return { input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 };
}

// The claude CLI rejects a draft-2020-12 `$schema` reference, so the key is dropped for every provider.
export function providerSchemaJson(schema: z.ZodType): string {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { io: "input" });
  return JSON.stringify(rest);
}

function providerArgs(provider: ProviderId, model: string, schemaJson: string, temp: string, timeoutMs: number) {
  if (provider === "anthropic") {
    return ["-p", "--model", model, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--settings",
      '{"disableAllHooks":true}', "--output-format", "json", "--json-schema", schemaJson,
      "--disable-slash-commands", "--no-session-persistence"];
  }
  const schemaPath = join(temp, "schema.json");
  writeFileSync(schemaPath, schemaJson, { mode: 0o600 });
  if (provider === "google") {
    return ["-p", "--model", model, "--output-format", "json", "--json-schema", schemaPath, "--mode", "plan",
      "--sandbox", "--disable-slash-commands", "--print-timeout", `${Math.ceil(timeoutMs / 1000)}s`];
  }
  return ["exec", "-m", model, "-s", "read-only", "--ephemeral", "--skip-git-repo-check",
    "--ignore-user-config", "--ignore-rules", "--output-schema", schemaPath, "-o", join(temp, "output.json"), "-"];
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function pruneProviderRuns(db: Database, now = Date.now()) {
  db.run("DELETE FROM provider_runs WHERE occurred_at < ?", [now - PROVIDER_RUNS_RETENTION_MS]);
}

/** Drops activity past retention at startup and once a day, even when no new attempt runs. */
export function scheduleProviderRunPruning(db: Database, signal: AbortSignal, now: () => number = Date.now) {
  const prune = () => {
    try {
      pruneProviderRuns(db, now());
    } catch {
      // Retention is retried on the next tick; reads apply the cutoff anyway.
    }
  };
  prune();
  const timer = setInterval(prune, DAY_MS);
  timer.unref?.();
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

export function createProviderRunner(options: {
  db: Database;
  config: () => AppConfig;
  baseEnv?: NodeJS.ProcessEnv;
  cliPaths?: Partial<Record<ProviderId, string>>;
  searchPath?: () => string | undefined;
  now?: () => number;
  notify?: Notify;
  signal?: AbortSignal;
}) {
  const { db, notify, signal: shutdownSignal, now = Date.now } = options;
  const baseEnv = options.baseEnv ?? process.env;
  const searchPath = options.searchPath ?? (() => baseEnv.PATH);
  const cooldown = db.query<{ cooldown_until: number | null }, [ProviderId]>(
    "SELECT cooldown_until FROM provider_health WHERE provider_id = ?");
  const getCooldown = (provider: ProviderId) => cooldown.get(provider)?.cooldown_until ?? 0;

  function recordRun(run: { at: number; task: TaskKind; feature: UsageFeature; provider: ProviderId; model: string; durationMs: number;
    tokens: Tokens | null; status: ProviderRunStatus; errorKind: string | null }) {
    try {
      db.run(`INSERT INTO provider_runs (occurred_at, task, feature, provider, model, duration_ms, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, status, error_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [run.at, run.task, run.feature,
        run.provider, run.model, Math.round(run.durationMs), run.tokens?.input ?? null, run.tokens?.output ?? null,
        run.tokens?.cacheRead ?? null, run.tokens?.cacheWrite ?? null, run.status, run.errorKind]);
      pruneProviderRuns(db, run.at);
    } catch {
      // Activity rows are best effort and never change the completion outcome.
    }
  }

  function recordFailure(provider: ProviderId, kind: ProviderErrorKind, message: string) {
    const config = options.config();
    const time = now();
    const cooldownUntil = kind === "invalid_output" ? null : time + 1000 *
      (kind === "transient" || kind === "cli_missing" ? config.providers.cooldown_sec : config.providers.quota_cooldown_sec);
    db.run(`INSERT INTO provider_health (provider_id, cooldown_until, consecutive_failures, last_error_kind, last_error_message, updated_at)
      VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT(provider_id) DO UPDATE SET
      cooldown_until = COALESCE(excluded.cooldown_until, provider_health.cooldown_until),
      consecutive_failures = provider_health.consecutive_failures + 1,
      last_error_kind = excluded.last_error_kind, last_error_message = excluded.last_error_message, updated_at = excluded.updated_at`,
      [provider, cooldownUntil, kind, message, time]);
    notify?.({ type: "provider.health", providerId: provider, cooldownUntil: getCooldown(provider) || null, errorKind: kind });
    return new ProviderError(kind, cooldownUntil ?? undefined, message);
  }

  const completion = (readOnly: boolean): Complete => async (task, prompt, schema, deadlineMs, feature, requestSignal) => {
    const signal = shutdownSignal && requestSignal ? AbortSignal.any([shutdownSignal, requestSignal]) : shutdownSignal ?? requestSignal;
    if (signal?.aborted) throw new ProviderError("cancelled");
    const config = options.config();
    const providers = task === "dictation_cleanup"
      ? config.providers.chain.filter((id) => config.providers.definitions[id].enabled)
      : getUntrustedProviders(config);
    const time = now();
    const provider = providers.find((id) => getCooldown(id) <= time);
    if (!provider) throw new ProviderError("cooldown", Math.min(...providers.map(getCooldown)));

    const def = config.providers.definitions[provider];
    const model =
      feature === "meetings"
        ? (def.models?.meetings ?? def.model)
        : feature === "automation:chatWishes"
          ? (def.models?.threads ?? def.model)
          : def.model;
    const { timeout_sec, cli_path } = def;
    const started = performance.now();
    const budget = Number.isFinite(deadlineMs) ? Math.min(deadlineMs, timeout_sec * 1000) : timeout_sec * 1000;
    const temp = mkdtempSync(join(tmpdir(), "pa-provider-"));
    const cwd = join(temp, "cwd");
    let run: { status: ProviderRunStatus; errorKind: string | null; tokens: Tokens | null } =
      { status: "error", errorKind: "unavailable", tokens: null };
    let child: ReturnType<typeof Bun.spawn<Buffer, number, number>> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const kill = () => {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", kill, { once: true });
    try {
      mkdirSync(cwd);
      const path = searchPath();
      const cli = options.cliPaths?.[provider] ?? resolveCli(cli_path, path);
      if (cli === null) throw new ProviderError("cli_missing", undefined, `${cli_path} not found on PATH`);
      const args = providerArgs(provider, model, providerSchemaJson(schema), temp, budget);
      const timeout = Math.floor(budget - (performance.now() - started));
      if (timeout <= 0) throw new ProviderError("timeout");
      const stdoutPath = join(temp, "stdout");
      const stderrPath = join(temp, "stderr");
      const stdoutFd = openSync(stdoutPath, "wx", 0o600);
      try {
        const stderrFd = openSync(stderrPath, "wx", 0o600);
        try {
          child = Bun.spawn({ cmd: [cli, ...args], cwd,
            stdin: Buffer.from(prompt), stdout: stdoutFd, stderr: stderrFd,
            env: buildProviderEnv({ baseEnv: { ...baseEnv, PATH: path }, suppressTalkback: true }) });
        } finally {
          closeSync(stderrFd);
        }
      } finally {
        closeSync(stdoutFd);
      }
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeout);
      const code = await child.exited;
      if (signal?.aborted) throw new ProviderError("cancelled");
      if (timedOut || performance.now() - started >= budget) throw new ProviderError("timeout");
      const stdout = readFileSync(stdoutPath, "utf8");
      const stderr = readFileSync(stderrPath, "utf8");
      const outputFile = Bun.file(join(temp, "output.json"));
      const output = provider === "codex" && await outputFile.exists() ? await outputFile.text() : undefined;
      const result = schema.safeParse(extractResult(provider, stdout, stderr, output, code));
      if (performance.now() - started >= budget) throw new ProviderError("timeout");
      if (!result.success) throw new ProviderError("invalid_output");
      run = { status: "ok", errorKind: null, tokens: tokensOf(provider, stdout) };

      if (!readOnly) {
        const successAt = now();
        db.run(`INSERT INTO provider_health (provider_id, last_success_at, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(provider_id) DO UPDATE SET cooldown_until = NULL, consecutive_failures = 0,
          last_error_kind = NULL, last_error_message = NULL, last_success_at = excluded.last_success_at,
          updated_at = excluded.updated_at`, [provider, successAt, successAt]);
        notify?.({ type: "provider.health", providerId: provider, cooldownUntil: null, errorKind: null });
      }
      return { data: result.data, providerId: provider, model };
    } catch (error) {
      kill();
      await child?.exited;
      const kind = signal?.aborted ? "cancelled" : error instanceof ProviderError ? error.kind : "unavailable";
      const message = error instanceof ProviderError ? error.message : kind;
      // Estimate input tokens when a CLI process was killed (timeout/cancelled) on a non-empty prompt (§6).
      const promptBytes = Buffer.byteLength(prompt, "utf8");
      const estimatedTokens: Tokens | null =
        (kind === "timeout" || kind === "cancelled") && child !== undefined && promptBytes > 0
          ? { input: Math.ceil(promptBytes / 4), output: 0, cacheRead: 0, cacheWrite: 0 }
          : null;
      run = { status: kind === "timeout" || kind === "cancelled" ? kind : "error", errorKind: kind === "cancelled" ? null : kind, tokens: estimatedTokens };
      if (kind === "cancelled") throw new ProviderError("cancelled");
      if (kind === "timeout" || kind === "cooldown") throw error;
      throw readOnly ? new ProviderError(kind, undefined, message) : recordFailure(provider, kind, message);
    } finally {
      signal?.removeEventListener("abort", kill);
      clearTimeout(timer);
      rmSync(temp, { recursive: true, force: true });
      if (!readOnly) recordRun({ at: time, task, feature, provider, model, durationMs: performance.now() - started, ...run });
    }
  };

  return {
    complete: completion(false),
    previewComplete: completion(true),
    untrustedReadyAt: () => Math.min(...getUntrustedProviders(options.config()).map(getCooldown)),
  };
}

export type ProviderRunner = ReturnType<typeof createProviderRunner>;
