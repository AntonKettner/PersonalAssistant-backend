import { afterEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { type Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { PROVIDER_RUNS_RETENTION_MS } from "@pa/shared";
import { parse, stringify } from "yaml";
import { createEventHub } from "../src/api/events";
import { createApi } from "../src/api/server";
import { createProviderRunner, scheduleProviderRunPruning } from "../src/core/providers";
import { createSecretsStore } from "../src/core/secrets";
import { loadSettings } from "../src/core/settings";
import { openState } from "../src/core/state";
import { createOpenWhisprReader } from "../src/ingest/openwhispr/db";
import { createOpenWhisprWatcher } from "../src/ingest/openwhispr/watcher";
import { createFeatureUsage, readFeature } from "../src/usage/features";
import { createUsageHistory } from "../src/usage/history";
import { createUsageLimits, probeClaudeUsage, probeCodexRateLimits, probeGeminiUsage } from "../src/usage/limits";
import { claudeUsageResponseToLimits, codexRateLimitsToLimits, geminiUsageToLimits } from "../src/usage/limitsMappers";
import { costOf, createPricing, parseRateTable, rateFor } from "../src/usage/pricing";
import { parseClaudeLine, parseCodexLine, scanUsage } from "../src/usage/scan";
import { createVoiceDispatcher } from "../src/voice/dispatch";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "pa-usage-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stateIn(root: string) {
  mkdirSync(join(root, "state"), { recursive: true });
  const db = openState(join(root, "state"));
  cleanups.push(() => db.close());
  return db;
}

const checkedAt = "2026-11-28T10:00:00.000Z";

describe("limit mappers", () => {
  test("Claude windows incl. opus/sonnet, model-scoped and extra usage; unsupported plans are unavailable", () => {
    const limits = claudeUsageResponseToLimits({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42.5, resets_at: "2026-11-28T12:00:00Z" },
        seven_day: { utilization: 130, resets_at: null },
        seven_day_opus: { utilization: 10, resets_at: null },
        seven_day_sonnet: null,
        model_scoped: [{ display_name: "Fable", utilization: 5, resets_at: null }, { display_name: 3 }],
        extra_usage: { is_enabled: true, monthly_limit: 200, used_credits: 50, utilization: null },
      },
    }, checkedAt);
    expect(limits.available).toBe(true);
    expect(limits.windows).toEqual([
      { id: "five_hour", kind: "session", label: "Session", usedPercent: 42.5, windowDurationMins: 300, resetsAt: "2026-11-28T12:00:00.000Z" },
      { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 100, windowDurationMins: 10080 },
      { id: "seven_day_fable", kind: "weekly", label: "Weekly · Fable", usedPercent: 5, windowDurationMins: 10080 },
      { id: "seven_day_opus", kind: "weekly", label: "Weekly · Opus", usedPercent: 10, windowDurationMins: 10080 },
      { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 25 },
    ]);
    expect(claudeUsageResponseToLimits({ rate_limits_available: false, rate_limits: null }, checkedAt))
      .toEqual({ provider: "claude", available: false, checkedAt, windows: [], reason: "unsupported" });
  });

  test("Codex positions map by duration, Free plans use monthly, foreign limit ids are ignored", () => {
    const limits = codexRateLimitsToLimits({ rateLimits: {
      limitId: "codex", primary: { usedPercent: 20, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 50, windowDurationMins: 10080 },
      individualLimit: { remainingPercent: 70, resetsAt: 1_800_000_000 },
    } }, checkedAt);
    expect(limits.windows.map((w) => [w.id, w.kind, w.usedPercent])).toEqual([["primary", "session", 20], ["secondary", "weekly", 50], ["individual", "monthly", 30]]);
    expect(limits.windows[0]?.resetsAt).toBe(new Date(1_800_000_000_000).toISOString());
    expect(codexRateLimitsToLimits({ rateLimits: { planType: "free", primary: { usedPercent: 1 } } }, checkedAt).windows[0]?.kind).toBe("monthly");
    expect(codexRateLimitsToLimits({ rateLimits: { limitId: "other", primary: { usedPercent: 1 } } }, checkedAt).windows).toEqual([]);
    expect(codexRateLimitsToLimits({ rateLimits: { limitId: "other" }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 9 } } } }, checkedAt)
      .windows.map((w) => w.usedPercent)).toEqual([9]);
  });

  test("Gemini groups map remaining fractions to used percent, skipping disabled buckets and epoch resets", () => {
    const limits = geminiUsageToLimits({ groups: [
      { name: "Gemini Models", buckets: [
        { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.25, reset_time: "2026-12-03T09:04:36Z" },
        { id: "gemini-5h", window: "5h", disabled: true, remaining_fraction: 0.99 },
      ] },
      { name: "Claude and GPT models", buckets: [
        { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
        { id: "3p-daily", window: "daily", remaining_fraction: 0.5 },
      ] },
    ] }, checkedAt);
    expect(limits.windows).toEqual([
      { id: "gemini-weekly", kind: "weekly", label: "Gemini Models · Weekly", usedPercent: 75, windowDurationMins: 10080, resetsAt: "2026-12-03T09:04:36.000Z" },
      { id: "3p-5h", kind: "session", label: "Claude and GPT models · Session", usedPercent: 0, windowDurationMins: 300 },
    ]);
    expect(geminiUsageToLimits({}, checkedAt)).toEqual({ provider: "gemini", available: false, checkedAt, windows: [], reason: "probeFailed" });
  });
});

describe("subscription probes", () => {
  test("Claude probe never yields a prompt, asks usage with skipBehaviors and aborts; a missing method is unsupported", async () => {
    let seen: { options: Options; yielded: number; usageArgs: unknown } | undefined;
    const fakeQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const state = { options: params.options, yielded: 0, usageArgs: undefined as unknown };
      seen = state;
      void (async () => {
        for await (const _message of params.prompt) state.yielded++;
      })();
      return {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (args: unknown) => {
          state.usageArgs = args;
          return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 1, resets_at: null } } };
        },
      };
    };
    const response = await probeClaudeUsage({ cliPath: "/opt/claude", baseEnv: { PATH: "/bin", HOME: "/h", TEST_SECRET: "x" }, query: fakeQuery });
    expect(claudeUsageResponseToLimits(response, checkedAt).windows).toHaveLength(1);
    expect(seen?.usageArgs).toEqual({ skipBehaviors: true });
    expect(seen?.options).toMatchObject({ pathToClaudeCodeExecutable: "/opt/claude", persistSession: false, allowedTools: [] });
    expect(seen?.options.abortController?.signal.aborted).toBe(true);
    expect(Object.keys(seen?.options.env ?? {})).not.toContain("TEST_SECRET");
    await Bun.sleep(5);
    expect(seen?.yielded).toBe(0);
    expect(await probeClaudeUsage({ cliPath: "/opt/claude", baseEnv: {}, query: () => ({}) })).toBe("unsupported");
  });

  test("Codex probe speaks app-server JSON-RPC and terminates the server", async () => {
    const dir = temp();
    const cli = join(dir, "codex");
    writeFileSync(cli, `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(join(dir, "log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  for (const line of buffer.split("\\n").slice(0, -1)) {
    const message = JSON.parse(line);
    appendFileSync(${JSON.stringify(join(dir, "log"))}, line + "\\n");
    if (message.method === "initialize") console.log(JSON.stringify({ id: message.id, result: { userAgent: "fake" } }));
    if (message.method === "account/rateLimits/read") {
      console.log(JSON.stringify({ method: "noise" }));
      console.log(JSON.stringify({ id: message.id, result: { rateLimits: { primary: { usedPercent: 33 } } } }));
    }
  }
  buffer = buffer.split("\\n").at(-1);
}
await Bun.sleep(60000);
`, { mode: 0o700 });
    const result = await probeCodexRateLimits({ cliPath: cli, baseEnv: { PATH: process.env.PATH }, version: "1.0.0", timeoutMs: 5000 });
    expect(codexRateLimitsToLimits(result, checkedAt).windows[0]?.usedPercent).toBe(33);
    const log = readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(log[0]).toEqual(["app-server"]);
    expect(log.slice(1).map((m: { method: string }) => m.method)).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
  });

  const fakeAgy = (dir: string, name: string, version: string, body: string) => {
    const cli = join(dir, name);
    writeFileSync(cli, `#!${process.execPath}
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(join(dir, `${name}.log`))}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
${body}
`, { mode: 0o700 });
    return { cli, calls: () => readFileSync(join(dir, `${name}.log`), "utf8").trim().split("\n").map((line) => JSON.parse(line)) };
  };
  const usageReply = readFileSync(join(import.meta.dir, "fixtures", "agy-usage-1.5.15.json"), "utf8").trim();
  const env = { PATH: process.env.PATH };

  test("Gemini probe checks the agy version, then runs /usage in JSON print mode past any notice lines", async () => {
    const dir = temp();
    const agy = fakeAgy(dir, "agy", "1.5.15", `console.log("Update available"); console.log(${JSON.stringify(usageReply)});`);
    const data = await probeGeminiUsage({ cliPath: agy.cli, baseEnv: env, timeoutMs: 5000 });
    expect(geminiUsageToLimits(data, checkedAt).windows.map((w) => [w.id, w.usedPercent, w.resetsAt])).toEqual([
      ["gemini-weekly", 100, "2026-12-03T09:04:36.000Z"], ["3p-5h", 0, undefined], ["3p-weekly", 0, undefined],
    ]);
    expect(agy.calls()).toEqual([["--version"], ["-p", "/usage", "--output-format", "json"]]);
  });

  test("Gemini probe never sends /usage unless every run proves a plain agy version of at least 1.1.11", async () => {
    const dir = temp();
    for (const [i, version] of ["1.1.10", "Update to 1.6.0 available\n1.1.9", "1.1.11-rc.1"].entries()) {
      const agy = fakeAgy(dir, `agy-old-${i}`, version, `console.log(${JSON.stringify(usageReply)});`);
      expect(await probeGeminiUsage({ cliPath: agy.cli, baseEnv: env, timeoutMs: 5000 })).toBe("unsupported");
      expect(agy.calls()).toEqual([["--version"]]);
    }
    const current = fakeAgy(dir, "agy-same-path", "1.1.11", `console.log(${JSON.stringify(usageReply)});`);
    await probeGeminiUsage({ cliPath: current.cli, baseEnv: env, timeoutMs: 5000 });
    writeFileSync(join(dir, "agy-same-path.log"), "");
    const downgraded = fakeAgy(dir, "agy-same-path", "1.1.10", `console.log(${JSON.stringify(usageReply)});`);
    expect(await probeGeminiUsage({ cliPath: downgraded.cli, baseEnv: env, timeoutMs: 5000 })).toBe("unsupported");
    expect(downgraded.calls()).toEqual([["--version"]]);
  });

  test("the real agy --version output passes the gate, and a symlink swapped after it never reaches an older build", async () => {
    const dir = temp();
    const realVersion = readFileSync(join(import.meta.dir, "fixtures", "agy-version-1.5.15.txt"), "utf8");
    const link = join(dir, "agy-link");
    const old = fakeAgy(dir, "agy-old", "1.1.10", `console.log(${JSON.stringify(usageReply)});`);
    const current = fakeAgy(dir, "agy-new", realVersion, `console.log(${JSON.stringify(usageReply)});`);
    writeFileSync(current.cli, readFileSync(current.cli, "utf8").replace('process.exit(0); }',
      `require("node:fs").rmSync(${JSON.stringify(link)}); require("node:fs").symlinkSync(${JSON.stringify(old.cli)}, ${JSON.stringify(link)}); process.exit(0); }`));
    symlinkSync(current.cli, link);
    const data = await probeGeminiUsage({ cliPath: link, baseEnv: env, timeoutMs: 5000 });
    expect(geminiUsageToLimits(data, checkedAt).available).toBe(true);
    expect(current.calls()).toEqual([["--version"], ["-p", "/usage", "--output-format", "json"]]);
    expect(existsSync(join(dir, "agy-old.log"))).toBe(false);
  });

  test("Gemini probe rejects model turns, failed runs and nonzero exits", async () => {
    const dir = temp();
    const replies = [
      JSON.stringify({ status: "SUCCESS", num_turns: 1, response: "hi", command: { name: "usage", data: {} } }),
      JSON.stringify({ status: "ERROR", num_turns: 0, command: { name: "usage", data: {} } }),
    ];
    for (const [i, reply] of replies.entries()) {
      const agy = fakeAgy(dir, `agy-${i}`, "1.5.15", `console.log(${JSON.stringify(reply)});`);
      await expect(probeGeminiUsage({ cliPath: agy.cli, baseEnv: env, timeoutMs: 5000 })).rejects.toThrow();
    }
    const failing = fakeAgy(dir, "agy-exit", "1.5.15", `console.log(${JSON.stringify(usageReply)}); process.exit(2);`);
    await expect(probeGeminiUsage({ cliPath: failing.cli, baseEnv: env, timeoutMs: 5000 })).rejects.toThrow();
  });

  test("a hung Gemini probe fails on its own deadline while the other providers still report", async () => {
    const dir = temp();
    const hung = fakeAgy(dir, "agy-hung", "1.5.16", `require("node:child_process").spawn("sleep", ["5"], { stdio: ["ignore", "inherit", "ignore"] }); await Bun.sleep(5000);`);
    const limits = createUsageLimits({
      enabled: () => true, claudeCli: () => "/opt/claude", codexCli: () => null, geminiCli: () => hung.cli, baseEnv: env, version: "1",
      probeClaude: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 3, resets_at: null } } }),
      probeGemini: (input) => probeGeminiUsage({ ...input, timeoutMs: 1500 }),
    });
    const result = await limits.read();
    expect(hung.calls()).toEqual([["--version"], ["-p", "/usage", "--output-format", "json"]]);
    expect(result?.providers.map((p) => [p.provider, p.available, p.reason])).toEqual([["claude", true, undefined], ["codex", false, "cliNotFound"], ["gemini", false, "probeFailed"]]);
  });

  test("limits fail closed when off, cache for 60 s, and report probe failures as unavailable", async () => {
    let enabled = false;
    let time = 0;
    let probes = 0;
    const limits = createUsageLimits({
      enabled: () => enabled, claudeCli: () => "/opt/claude", codexCli: () => null, geminiCli: () => null, baseEnv: {}, version: "1", now: () => time,
      probeClaude: async () => {
        probes++;
        throw new Error("boom");
      },
    });
    expect(await limits.read()).toBeNull();
    expect(probes).toBe(0);
    enabled = true;
    const first = await limits.read();
    expect(first?.providers).toEqual([
      { provider: "claude", available: false, checkedAt: new Date(0).toISOString(), windows: [], reason: "probeFailed" },
      { provider: "codex", available: false, checkedAt: new Date(0).toISOString(), windows: [], reason: "cliNotFound" },
      { provider: "gemini", available: false, checkedAt: new Date(0).toISOString(), windows: [], reason: "cliNotFound" },
    ]);
    time = 59_000;
    await limits.read();
    expect(probes).toBe(1);
    time = 61_000;
    await limits.read();
    expect(probes).toBe(2);
  });
});

describe("usage history scan", () => {
  const SECRET = "TOPSECRET-CONTENT";
  const claudeLine = (id: string, output: number, ts = "2026-11-27T10:00:00Z") => JSON.stringify({
    type: "assistant", timestamp: ts, requestId: `req-${id}`, sessionId: "s",
    message: { id, model: "claude-opus-4-5", content: [{ type: "text", text: SECRET }], usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } },
  });

  type Totals = { day: string; provider: string; model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
  const totals = (db: Database) => db.query<Totals, []>(`SELECT day, provider, model, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
    SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens FROM (
      SELECT day, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage_history
      UNION ALL SELECT day, 'claude', model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage_claude_messages)
    GROUP BY day, provider, model ORDER BY provider`).all();

  test("parsers read only usage numbers; Claude blocks dedupe, Codex carries the model and skips repeated totals", () => {
    expect(parseClaudeLine(JSON.stringify({ type: "user", message: { content: SECRET } }))).toBeNull();
    expect(parseClaudeLine(claudeLine("m1", 7))).toMatchObject({ model: "claude-opus-4-5", input: 10, output: 7, dedupeKey: "m1:req-m1" });
    const state = { model: "", lastTotal: null };
    const token = (last: object, total: object) => JSON.stringify({ timestamp: "2026-11-27T10:00:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: total } } });
    expect(parseCodexLine(token({ input_tokens: 5, output_tokens: 5 }, { a: 1 }), state)).toBeNull();
    parseCodexLine(JSON.stringify({ type: "turn_context", payload: { model: "gpt-6", cwd: SECRET } }), state);
    expect(parseCodexLine(token({ input_tokens: 50, cached_input_tokens: 20, output_tokens: 5 }, { a: 2 }), state))
      .toMatchObject({ model: "gpt-6", input: 30, cacheRead: 20, output: 5 });
    expect(parseCodexLine(token({ input_tokens: 50, output_tokens: 5 }, { a: 2 }), state)).toBeNull();
  });

  test("scan aggregates per day and model, stores no content or paths, and rescans only changed files", async () => {
    const root = temp();
    const claudeDir = join(root, ".claude", "projects", "secret-project-name");
    const codexDir = join(root, ".codex", "sessions", "2026");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    const claudeFile = join(claudeDir, "session.jsonl");
    writeFileSync(claudeFile, [claudeLine("m1", 3), claudeLine("m1", 7), claudeLine("m2", 1), "not json", ""].join("\n"));
    writeFileSync(join(codexDir, "rollout.jsonl"), [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6" } }),
      JSON.stringify({ timestamp: "2026-11-27T11:00:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9, output_tokens: 1 }, total_token_usage: { t: 1 } } } }),
    ].join("\n"));
    const db = stateIn(root);
    const sources = [{ provider: "claude" as const, dir: join(root, ".claude", "projects") }, { provider: "codex" as const, dir: join(root, ".codex", "sessions") }];
    expect(await scanUsage(db, sources)).toBe(2);
    const rows = totals(db);
    expect(rows).toEqual([
      { day: "2026-11-27", provider: "claude", model: "claude-opus-4-5", input_tokens: 20, output_tokens: 8, cache_read_tokens: 200, cache_write_tokens: 10 },
      { day: "2026-11-27", provider: "codex", model: "gpt-6", input_tokens: 9, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
    ]);
    const dump = JSON.stringify([...db.query("SELECT * FROM usage_history").all(), ...db.query("SELECT * FROM usage_claude_messages").all(), ...db.query("SELECT * FROM usage_scan_files").all(), ...db.query("SELECT * FROM kv_state").all()]);
    expect(dump).not.toContain(SECRET);
    expect(dump).not.toContain("secret-project-name");
    expect(await scanUsage(db, sources)).toBe(0);
    appendFileSync(claudeFile, `\n${claudeLine("m3", 2)}`);
    expect(await scanUsage(db, sources)).toBe(1);
    expect(totals(db).find((row) => row.provider === "claude")?.output_tokens).toBe(10);
  });

  test("a Claude message repeated in a resumed session's file counts once", async () => {
    const root = temp();
    const dir = join(root, "projects", "p");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "original.jsonl"), [claudeLine("m1", 4), claudeLine("m2", 6)].join("\n"));
    writeFileSync(join(dir, "resumed.jsonl"), [claudeLine("m1", 4), claudeLine("m2", 6), claudeLine("m3", 5)].join("\n"));
    const db = stateIn(root);
    expect(await scanUsage(db, [{ provider: "claude", dir: join(root, "projects") }])).toBe(2);
    expect(totals(db)).toEqual([
      { day: "2026-11-27", provider: "claude", model: "claude-opus-4-5", input_tokens: 30, output_tokens: 15, cache_read_tokens: 300, cache_write_tokens: 15 },
    ]);
  });

  test("history fails closed when off and wipes its aggregates", async () => {
    const root = temp();
    const dir = join(root, "projects", "p");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.jsonl"), claudeLine("m1", 4));
    const db = stateIn(root);
    let enabled = false;
    const history = createUsageHistory({
      db, enabled: () => enabled, sources: () => [{ provider: "claude", dir: join(root, "projects") }],
      pricing: async () => parseRateTable({ "anthropic/claude-opus-4-5": { input_cost_per_token: 0.001, output_cost_per_token: 0.002 } }),
    });
    expect(await history.read()).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM usage_scan_files").get()).toEqual({ n: 0 });
    enabled = true;
    const result = await history.read({ from: "2026-11-01" });
    expect(result?.rows[0]).toMatchObject({ model: "claude-opus-4-5", inputTokens: 10, outputTokens: 4, cacheReadTokens: 100 });
    expect(result?.rows[0]?.costUsd).toBeCloseTo(10 * 0.001 + 4 * 0.002 + 100 * 0.001 + 5 * 0.001);
    history.wipe();
    expect(db.query("SELECT COUNT(*) AS n FROM usage_history").get()).toEqual({ n: 0 });
  });
});

describe("pricing", () => {
  test("parses LiteLLM rates with aliases and falls back to input for cache rates", () => {
    const table = parseRateTable({
      "anthropic/claude-x": { input_cost_per_token: 1, output_cost_per_token: 2, cache_read_input_token_cost: 0.1 },
      "bedrock/claude-x": { input_cost_per_token: 9, output_cost_per_token: 9 },
      "gpt-6": { input_cost_per_token: 3, output_cost_per_token: 4 },
      "broken": { input_cost_per_token: 1 },
      sample_spec: "x",
    });
    expect(rateFor(table, "claude-x-20251101")).toEqual({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 });
    expect(rateFor(table, "openai/gpt-6")?.input).toBe(3);
    expect(rateFor(table, "broken")).toBeUndefined();
    expect(costOf(undefined, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });

  test("caches the table daily on disk and keeps a stale copy when a refresh fails", async () => {
    const stateDir = temp();
    let time = 0;
    let fetches = 0;
    let fail = false;
    const fetcher = async () => {
      fetches++;
      if (fail) throw new Error("offline");
      return Response.json({ "gpt-6": { input_cost_per_token: 3, output_cost_per_token: 4 } });
    };
    const pricing = createPricing({ stateDir, fetch: fetcher, now: () => time });
    expect((await pricing()).size).toBe(1);
    time = 1000;
    await pricing();
    expect(fetches).toBe(1);
    fail = true;
    time = 2 * 24 * 60 * 60 * 1000;
    const reloaded = createPricing({ stateDir, fetch: fetcher, now: () => time });
    expect(rateFor(await reloaded(), "gpt-6")?.output).toBe(4);
    expect(fetches).toBe(2);
  });
});

describe("usage API toggles", () => {
  function api() {
    const root = temp();
    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    for (const dir of [stateDir, configDir, join(stateDir, "inbox")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(configDir, "config.yaml"), "# keep\nversion: 1\nroots:\n  privat: " + JSON.stringify(root) + "\n");
    writeFileSync(join(configDir, "routes.yaml"), stringify({ version: 1, routes: [] }));
    const settings = loadSettings({ configDir, stateDir, homeDir: root });
    const db = openState(stateDir);
    cleanups.push(() => db.close());
    const providers = createProviderRunner({ db, config: () => settings.get().config });
    const read = createOpenWhisprReader({ config: () => settings.get().config.openwhispr, routes: () => settings.get().routes.routes });
    const watcher = createOpenWhisprWatcher({ db, settings, read, providers, stateDir, homeDir: root, micInUse: async () => [] });
    const secrets = createSecretsStore({});
    const events = createEventHub();
    cleanups.push(() => events.close());
    const dispatcher = createVoiceDispatcher({ socketPath: join(stateDir, "pa.sock"), settings: settings.get, secrets: secrets.get, paBin: () => null, resolveCli: () => null });
    let probes = 0;
    let wiped = 0;
    const usageLimits = createUsageLimits({
      enabled: () => settings.get().config.insights.subscription_usage, claudeCli: () => "/opt/claude", codexCli: () => null, geminiCli: () => null, baseEnv: {}, version: "1",
      probeClaude: async () => {
        probes++;
        return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 3, resets_at: null } } };
      },
    });
    const history = createUsageHistory({ db, enabled: () => settings.get().config.insights.agent_usage_history, sources: () => [], pricing: async () => new Map() });
    const usageHistory = { ...history, wipe: () => { wiped++; history.wipe(); } };
    const handler = createApi({ db, settings, watcher, dispatcher, secrets, events, homeDir: root, resolveCli: () => null, paBin: () => null, usageLimits, usageHistory,
      featureUsage: createFeatureUsage({ db, pricing: async () => new Map() }) });
    const call = (method: string, path: string, body?: unknown) => handler(new Request(`http://localhost${path}`, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }), { timeout: () => {} });
    return { call, db, configPath: join(configDir, "config.yaml"), probes: () => probes, wiped: () => wiped };
  }

  test("both endpoints are 403 until enabled; settings persist in config.yaml and turning history off wipes it", async () => {
    const h = api();
    expect((await h.call("GET", "/api/usage/limits")).status).toBe(403);
    expect((await h.call("GET", "/api/usage/history")).status).toBe(403);
    expect(h.probes()).toBe(0);
    expect(await (await h.call("GET", "/api/usage/settings")).json()).toEqual({ subscriptionUsage: false, agentUsageHistory: false });
    expect(await (await h.call("PUT", "/api/usage/settings", { subscriptionUsage: true, agentUsageHistory: true })).json())
      .toEqual({ subscriptionUsage: true, agentUsageHistory: true });
    expect(parse(readFileSync(h.configPath, "utf8")).insights).toEqual({ subscription_usage: true, agent_usage_history: true });
    const limits = await (await h.call("GET", "/api/usage/limits")).json();
    expect(limits.providers[0].windows[0].usedPercent).toBe(3);
    expect((await h.call("GET", "/api/usage/history?from=2026-01-01")).status).toBe(200);
    expect((await h.call("GET", "/api/usage/history?from=yesterday")).status).toBe(400);
    await h.call("PUT", "/api/usage/settings", { agentUsageHistory: false });
    expect(h.wiped()).toBe(1);
    expect((await h.call("GET", "/api/usage/history")).status).toBe(403);
    expect((await h.call("GET", "/api/usage/limits")).status).toBe(200);
  });

  test("the chat-wishes and meeting-sync automations are on by default and their switches persist in config.yaml", async () => {
    const h = api();
    expect(await (await h.call("GET", "/api/automations/settings")).json()).toEqual({ chatWishes: true, meetingSync: true });
    expect(await (await h.call("PUT", "/api/automations/settings", { chatWishes: false })).json()).toEqual({ chatWishes: false, meetingSync: true });
    expect(await (await h.call("PUT", "/api/automations/settings", { meetingSync: false })).json()).toEqual({ chatWishes: false, meetingSync: false });
    const saved = parse(readFileSync(h.configPath, "utf8"));
    expect(saved.automations).toEqual({ chat_wishes: { enabled: false } });
    expect(saved.openwhispr).toEqual({ enabled: false });
    expect((await h.call("PUT", "/api/automations/settings", { chatWishes: "no" })).status).toBe(400);
    expect(await (await h.call("GET", "/api/automations/settings")).json()).toEqual({ chatWishes: false, meetingSync: false });
  });

  test("activity lists provider runs newest first with paging, without the history opt-in", async () => {
    const h = api();
    const now = Date.now();
    for (const [i, status] of (["ok", "error", "timeout"] as const).entries()) {
      h.db.run(`INSERT INTO provider_runs (occurred_at, task, provider, model, duration_ms, input_tokens, output_tokens, status, error_kind)
        VALUES (?, 'synthesis', 'anthropic', 'claude-opus-5-5', 1200, ?, ?, ?, ?)`, [now + i, status === "ok" ? 10 : null, status === "ok" ? 2 : null, status, status === "ok" ? null : status]);
    }
    const first = await (await h.call("GET", "/api/usage/activity?limit=2")).json();
    expect(first.runs.map((run: { status: string }) => run.status)).toEqual(["timeout", "error"]);
    expect(first.runs[0]).toEqual({ id: 3, occurredAt: now + 2, task: "synthesis", provider: "anthropic", model: "claude-opus-5-5",
      durationMs: 1200, inputTokens: null, outputTokens: null, status: "timeout", errorKind: "timeout" });
    expect(first.nextBefore).toEqual({ occurredAt: now + 1, id: 2 });
    const { occurredAt, id } = first.nextBefore;
    const second = await (await h.call("GET", `/api/usage/activity?limit=2&beforeAt=${occurredAt}&beforeId=${id}`)).json();
    expect(second).toMatchObject({ runs: [{ id: 1, status: "ok", inputTokens: 10, outputTokens: 2 }], nextBefore: null });
    expect((await h.call("GET", "/api/usage/activity?limit=0")).status).toBe(400);
    expect((await h.call("GET", "/api/usage/activity?beforeId=2")).status).toBe(400);
  });

  test("features lists the backend's calls by feature without the history opt-in", async () => {
    const h = api();
    h.db.run(`INSERT INTO provider_runs (occurred_at, task, feature, provider, model, duration_ms, input_tokens, output_tokens, status, error_kind)
      VALUES (?, 'synthesis', 'automation:chatWishes', 'anthropic', 'claude-opus-5-5', 10, 40, 4, 'ok', NULL)`, [Date.now()]);
    const body = await (await h.call("GET", "/api/usage/features")).json();
    expect(body.rows).toMatchObject([{ feature: "automation:chatWishes", inputTokens: 40, outputTokens: 4, costUsd: null }]);
    expect((await (await h.call("GET", "/api/usage/features?byHour=1")).json()).rows[0].hour).toBe(new Date().getHours());
    expect((await h.call("GET", "/api/usage/features?from=yesterday")).status).toBe(400);
    expect(await (await h.call("GET", "/api/usage/rates?model=a&model=b")).json()).toEqual({ rates: { a: null, b: null } });
    expect((await h.call("GET", "/api/usage/rates")).status).toBe(400);
  });

  test("activity pages by (occurred_at, id): every run appears once, newest first, whatever the times and page size", async () => {
    const h = api();
    const now = Date.now();
    await fc.assert(fc.asyncProperty(fc.array(fc.nat(5), { minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 5 }), async (ages, limit) => {
      h.db.run("DELETE FROM provider_runs");
      for (const age of ages) {
        h.db.run(`INSERT INTO provider_runs (occurred_at, task, provider, model, duration_ms, input_tokens, output_tokens, status, error_kind)
          VALUES (?, 'synthesis', 'anthropic', 'claude-opus-5-5', 10, NULL, NULL, 'ok', NULL)`, [now - age]);
      }
      const seen: Array<[number, number]> = [];
      let query = `limit=${limit}`;
      for (let pages = 0; ; pages++) {
        expect(pages).toBeLessThanOrEqual(Math.ceil(ages.length / limit));
        const page = await (await h.call("GET", `/api/usage/activity?${query}`)).json();
        seen.push(...page.runs.map((run: { occurredAt: number; id: number }) => [run.occurredAt, run.id] as [number, number]));
        if (!page.nextBefore) break;
        query = `limit=${limit}&beforeAt=${page.nextBefore.occurredAt}&beforeId=${page.nextBefore.id}`;
      }
      const all = h.db.query<{ occurred_at: number; id: number }, []>("SELECT occurred_at, id FROM provider_runs").all();
      expect(seen).toEqual(all.map((r): [number, number] => [r.occurred_at, r.id]).sort((x, y) => y[0] - x[0] || y[1] - x[1]));
    }), { numRuns: 40 });
  });

  test("activity hides runs past the 90-day retention, and pruning removes them at startup without a new attempt", async () => {
    const h = api();
    const now = Date.now();
    for (const at of [now - PROVIDER_RUNS_RETENTION_MS - 60_000, now - 1000]) {
      h.db.run(`INSERT INTO provider_runs (occurred_at, task, provider, model, duration_ms, input_tokens, output_tokens, status, error_kind)
        VALUES (?, 'synthesis', 'anthropic', 'claude-opus-5-5', 10, NULL, NULL, 'ok', NULL)`, [at]);
    }
    const listed = await (await h.call("GET", "/api/usage/activity")).json();
    expect(listed.runs.map((run: { occurredAt: number }) => run.occurredAt)).toEqual([now - 1000]);
    const stop = new AbortController();
    scheduleProviderRunPruning(h.db, stop.signal, () => now);
    stop.abort();
    expect(h.db.query("SELECT occurred_at FROM provider_runs").all()).toEqual([{ occurred_at: now - 1000 }]);
  });
});

describe("feature usage", () => {
  test("sums the backend's own calls per day, feature, provider and model, cache traffic included; old rows read as other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pa-features-"));
    const db = openState(dir);
    try {
      const at = new Date(2026, 10, 29, 15).getTime();
      const insert = (feature: string | null, input: number | null, output: number | null, when = at, cache: [number | null, number | null] = [null, null]) =>
        db.run(`INSERT INTO provider_runs (occurred_at, task, feature, provider, model, duration_ms, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, status, error_kind) VALUES (?, 'synthesis', ?, 'anthropic', 'claude-opus-5-5', 10, ?, ?, ?, ?, 'ok', NULL)`,
        [when, feature, input, output, cache[0], cache[1]]);
      insert("automation:chatWishes", 100, 10, at, [500, 100]);
      insert("automation:chatWishes", 50, 5);
      insert("meetings", 7, 1);
      insert(null, 3, 1);
      insert("bogus", 2, 0);
      insert("meetings", null, null);
      insert("meetings", 1000, 1000, at + 24 * 60 * 60 * 1000);
      const rate = { input: 0.001, output: 0.01, cacheRead: 0.0001, cacheWrite: 0.002 };
      let priced = 0;
      const usage = createFeatureUsage({ db, pricing: async () => { priced++; return new Map([["claude-opus-5-5", rate]]); }, now: () => at });
      const { rows } = await usage.read({ from: "2026-11-29", to: "2026-11-29" });
      const byFeature = Object.fromEntries(rows.map((row) => [row.feature, row]));
      expect(rows.every((row) => row.day === "2026-11-29" && row.provider === "anthropic" && row.hour === undefined)).toBe(true);
      expect(byFeature["automation:chatWishes"]).toMatchObject({ inputTokens: 150, outputTokens: 15, cacheReadTokens: 500, cacheWriteTokens: 100 });
      expect(byFeature["automation:chatWishes"]?.costUsd).toBeCloseTo(0.15 + 0.15 + 0.05 + 0.2, 6);
      expect(byFeature.meetings).toMatchObject({ inputTokens: 7, outputTokens: 1, cacheReadTokens: 0 });
      expect(byFeature.other).toMatchObject({ inputTokens: 5, outputTokens: 1 });
      expect(rows).toHaveLength(3);
      const hourly = await usage.read({ from: "2026-11-30", byHour: true });
      expect(hourly.rows).toEqual([{ day: "2026-11-30", hour: 15, feature: "meetings", provider: "anthropic", model: "claude-opus-5-5",
        inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: expect.closeTo(11, 6) }]);
      const calls = priced;
      expect(await usage.read({ from: "2027-01-01" })).toEqual({ rows: [] });
      expect(priced).toBe(calls);
      expect(await usage.rates(["claude-opus-5-5", "unknown"])).toEqual({ "claude-opus-5-5": rate, unknown: null });
      expect(readFeature("automation:")).toBe("other");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
