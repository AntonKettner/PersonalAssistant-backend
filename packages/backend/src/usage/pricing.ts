// LiteLLM rate parsing ported from T3 Code usagePricing.ts (MIT, Copyright (c) 2026 T3 Tools Inc.); license text in packages/backend/LICENSE-T3CODE.txt.
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, readText } from "../core/safety";

export const LITELLM_PRICES_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const PRICING_TTL_MS = 24 * 60 * 60 * 1000;
const FIRST_PARTY = new Set(["anthropic", "openai"]);

const RateSchema = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() });
export type TokenRate = z.infer<typeof RateSchema>;
export type RateTable = ReadonlyMap<string, TokenRate>;
const CacheSchema = z.object({ fetchedAt: z.number(), models: z.record(z.string(), RateSchema) });

const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

// Keeps only models with both input and output rates; missing cache rates fall back to input pricing.
export function parseRateTable(document: unknown): Map<string, TokenRate> {
  const table = new Map<string, TokenRate>();
  if (typeof document !== "object" || document === null) return table;
  const aliases = new Map<string, { rate: TokenRate; firstParty: boolean }>();
  for (const [name, raw] of Object.entries(document)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const input = finite(entry.input_cost_per_token);
    const output = finite(entry.output_cost_per_token);
    if (input === null || output === null) continue;
    const key = name.trim().toLowerCase();
    const rate = { input, output, cacheRead: finite(entry.cache_read_input_token_cost) ?? input, cacheWrite: finite(entry.cache_creation_input_token_cost) ?? input };
    table.set(key, rate);
    const slash = key.lastIndexOf("/");
    if (slash < 0) continue;
    const alias = key.slice(slash + 1);
    const firstParty = FIRST_PARTY.has(key.slice(0, key.indexOf("/")));
    const held = aliases.get(alias);
    if (!held || (firstParty && !held.firstParty)) aliases.set(alias, { rate, firstParty });
  }
  for (const [alias, { rate }] of aliases) if (!table.has(alias)) table.set(alias, rate);
  return table;
}

export function rateFor(table: RateTable, model: string): TokenRate | undefined {
  const key = model.trim().toLowerCase();
  const bare = key.slice(key.lastIndexOf("/") + 1);
  return table.get(key) ?? table.get(bare) ?? table.get(bare.replace(/-\d{8}$/, "")) ?? table.get(bare.replace(/\[.*\]$/, ""));
}

export function costOf(rate: TokenRate | undefined, sums: { input: number; output: number; cacheRead: number; cacheWrite: number }): number | null {
  if (!rate) return null;
  return sums.input * rate.input + sums.output * rate.output + sums.cacheRead * rate.cacheRead + sums.cacheWrite * rate.cacheWrite;
}

// Daily-cached LiteLLM price table; a failed refresh keeps the stale copy, and no copy means unpriced rows.
export function createPricing(options: { stateDir: string; fetch?: (url: string) => Promise<Response>; now?: () => number }) {
  const { now = Date.now } = options;
  const path = join(options.stateDir, "litellm-prices.json");
  const get = options.fetch ?? ((url: string) => fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" }));
  let memo: { fetchedAt: number; table: RateTable } | undefined;

  function readCache() {
    try {
      const parsed = CacheSchema.safeParse(JSON.parse(readText(path) ?? "null"));
      return parsed.success ? { fetchedAt: parsed.data.fetchedAt, table: new Map(Object.entries(parsed.data.models)) } : undefined;
    } catch {
      return undefined;
    }
  }

  return async function table(): Promise<RateTable> {
    memo ??= readCache();
    if (memo && now() - memo.fetchedAt < PRICING_TTL_MS) return memo.table;
    try {
      const response = await get(LITELLM_PRICES_URL);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = parseRateTable(await response.json());
      if (parsed.size === 0) throw new Error("empty table");
      memo = { fetchedAt: now(), table: parsed };
      atomicWrite(path, JSON.stringify({ fetchedAt: memo.fetchedAt, models: Object.fromEntries(parsed) }));
    } catch {
      memo = { fetchedAt: memo?.fetchedAt ?? 0, table: memo?.table ?? new Map() };
    }
    return memo.table;
  };
}
