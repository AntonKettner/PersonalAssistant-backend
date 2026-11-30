import { type Database } from "bun:sqlite";
import { join } from "node:path";
import { type UsageHistoryResponse } from "@pa/shared";
import { expandHome } from "@pa/shared/paths";
import { costOf, rateFor, type RateTable } from "./pricing";
import { scanUsage, type UsageProvider } from "./scan";

export const SCAN_INTERVAL_MS = 5 * 60 * 1000;

export function usageSources(env: Record<string, string | undefined>, homeDir?: string): { provider: UsageProvider; dir: string }[] {
  const claude = env.CLAUDE_CONFIG_DIR?.trim() || "~/.claude";
  const codex = env.CODEX_HOME?.trim() || "~/.codex";
  return [
    { provider: "claude", dir: join(expandHome(claude, homeDir), "projects") },
    { provider: "codex", dir: join(expandHome(codex, homeDir), "sessions") },
  ];
}

type Row = { day: string; provider: UsageProvider; model: string; input: number; output: number; cache_read: number; cache_write: number };

export function createUsageHistory(options: {
  db: Database;
  enabled: () => boolean;
  sources: () => { provider: UsageProvider; dir: string }[];
  pricing: () => Promise<RateTable>;
  now?: () => number;
}) {
  const { db, now = Date.now } = options;
  let scannedAt: number | null = null;
  let inflight: Promise<void> | undefined;

  function scan(): Promise<void> {
    inflight ??= scanUsage(db, options.sources()).then(() => {
      scannedAt = now();
    }).finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  // Returns null when the toggle is off, so callers fail closed without touching any transcript.
  async function read(range: { from?: string; to?: string } = {}): Promise<UsageHistoryResponse | null> {
    if (!options.enabled()) return null;
    if (scannedAt === null || now() - scannedAt >= SCAN_INTERVAL_MS) await scan();
    if (!options.enabled()) return null;
    const table = await options.pricing();
    const rows = db.query<Row, [string | null, string | null]>(`SELECT day, provider, model, SUM(input_tokens) AS input,
      SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write FROM (
        SELECT day, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage_history
        UNION ALL
        SELECT day, 'claude', model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage_claude_messages)
      WHERE (?1 IS NULL OR day >= ?1) AND (?2 IS NULL OR day <= ?2) GROUP BY day, provider, model ORDER BY day, provider, model`)
      .all(range.from ?? null, range.to ?? null);
    return {
      scannedAt,
      rows: rows.map((row) => ({
        day: row.day, provider: row.provider, model: row.model, inputTokens: row.input, outputTokens: row.output,
        cacheReadTokens: row.cache_read, cacheWriteTokens: row.cache_write,
        costUsd: costOf(rateFor(table, row.model), { input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write }),
      })),
    };
  }

  function wipe(): void {
    db.transaction(() => {
      db.run("DELETE FROM usage_history");
      db.run("DELETE FROM usage_claude_messages");
      db.run("DELETE FROM usage_scan_files");
    })();
    scannedAt = null;
  }

  return { read, wipe };
}

export type UsageHistory = ReturnType<typeof createUsageHistory>;
