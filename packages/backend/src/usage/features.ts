import { type Database } from "bun:sqlite";
import { PROVIDER_RUNS_RETENTION_MS, UsageFeatureSchema, type UsageFeature, type UsageFeaturesResponse } from "@pa/shared";
import { costOf, rateFor, type RateTable } from "./pricing";

type Row = { occurred_at: number; feature: string | null; provider: string; model: string; input_tokens: number | null; output_tokens: number | null };

const localDay = (ms: number) => {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** A stored feature, or "other" for rows recorded before features existed or with an unknown value. */
export const readFeature = (value: string | null): UsageFeature =>
  (UsageFeatureSchema.safeParse(value).success ? value : "other") as UsageFeature;

// Token usage of the backend's own model calls per local day, feature, provider and model.
export function createFeatureUsage(options: { db: Database; pricing: () => Promise<RateTable>; now?: () => number }) {
  const { db, now = Date.now } = options;
  return async function read(range: { from?: string; to?: string } = {}): Promise<UsageFeaturesResponse> {
    const rows = db.query<Row, [number]>(`SELECT occurred_at, feature, provider, model, input_tokens, output_tokens FROM provider_runs
      WHERE occurred_at >= ? AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)`).all(now() - PROVIDER_RUNS_RETENTION_MS);
    const table = await options.pricing();
    const sums = new Map<string, { day: string; feature: UsageFeature; provider: string; model: string; input: number; output: number }>();
    for (const row of rows) {
      const day = localDay(row.occurred_at);
      if ((range.from && day < range.from) || (range.to && day > range.to)) continue;
      const feature = readFeature(row.feature);
      const key = [day, feature, row.provider, row.model].join("\0");
      const sum = sums.get(key) ?? { day, feature, provider: row.provider, model: row.model, input: 0, output: 0 };
      sum.input += row.input_tokens ?? 0;
      sum.output += row.output_tokens ?? 0;
      sums.set(key, sum);
    }
    return {
      rows: [...sums.values()].map((sum) => ({
        day: sum.day, feature: sum.feature, provider: sum.provider, model: sum.model, inputTokens: sum.input, outputTokens: sum.output,
        costUsd: costOf(rateFor(table, sum.model), { input: sum.input, output: sum.output, cacheRead: 0, cacheWrite: 0 }),
      })),
    };
  };
}

export type FeatureUsage = ReturnType<typeof createFeatureUsage>;
