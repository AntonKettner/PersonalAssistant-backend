import { type Database } from "bun:sqlite";
import { PROVIDER_RUNS_RETENTION_MS, UsageFeatureSchema, type UsageFeature, type UsageFeaturesResponse } from "@pa/shared";
import { costOf, rateFor, type RateTable, type TokenRate } from "./pricing";

type Row = { occurred_at: number; feature: string | null; provider: string; model: string; input_tokens: number | null;
  output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null };
type Sum = { day: string; hour?: number; feature: UsageFeature; provider: string; model: string;
  input: number; output: number; cacheRead: number; cacheWrite: number };

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** A stored feature, or "other" for rows recorded before features existed or with an unknown value. */
export const readFeature = (value: string | null): UsageFeature =>
  (UsageFeatureSchema.safeParse(value).success ? value : "other") as UsageFeature;

// Token usage of the backend's own model calls per local day (or hour), feature, provider and model.
export function createFeatureUsage(options: { db: Database; pricing: () => Promise<RateTable>; now?: () => number }) {
  const { db, now = Date.now } = options;

  async function read(range: { from?: string; to?: string; byHour?: boolean } = {}): Promise<UsageFeaturesResponse> {
    const rows = db.query<Row, [number]>(`SELECT occurred_at, feature, provider, model, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens FROM provider_runs WHERE occurred_at >= ? AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)`)
      .all(now() - PROVIDER_RUNS_RETENTION_MS);
    const sums = new Map<string, Sum>();
    for (const row of rows) {
      const date = new Date(row.occurred_at);
      const day = localDay(date);
      if ((range.from && day < range.from) || (range.to && day > range.to)) continue;
      const hour = range.byHour ? date.getHours() : undefined;
      const feature = readFeature(row.feature);
      const key = [day, hour, feature, row.provider, row.model].join("\0");
      const sum = sums.get(key) ?? { day, hour, feature, provider: row.provider, model: row.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      sum.input += row.input_tokens ?? 0;
      sum.output += row.output_tokens ?? 0;
      sum.cacheRead += row.cache_read_tokens ?? 0;
      sum.cacheWrite += row.cache_write_tokens ?? 0;
      sums.set(key, sum);
    }
    if (sums.size === 0) return { rows: [] };
    const table = await options.pricing();
    return {
      rows: [...sums.values()].map(({ input, output, cacheRead, cacheWrite, hour, ...rest }) => ({
        ...rest, ...(hour === undefined ? {} : { hour }), inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
        costUsd: costOf(rateFor(table, rest.model), { input, output, cacheRead, cacheWrite }),
      })),
    };
  }

  async function rates(models: readonly string[]): Promise<Record<string, TokenRate | null>> {
    const table = await options.pricing();
    return Object.fromEntries(models.map((model) => [model, rateFor(table, model) ?? null]));
  }

  return { read, rates };
}

export type FeatureUsage = ReturnType<typeof createFeatureUsage>;
