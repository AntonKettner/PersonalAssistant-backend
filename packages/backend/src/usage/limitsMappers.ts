// Ported from T3 Code limit mappers (MIT, Copyright (c) 2026 T3 Tools Inc.); license text in packages/backend/LICENSE-T3CODE.txt.
import { type ProviderLimits, type UsageWindow } from "@pa/shared";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;
const KIND_ORDER = { session: 0, weekly: 1, monthly: 2 } as const;

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

const sortWindows = (windows: UsageWindow[]) => [...windows].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id.localeCompare(b.id));

function isoFromEpochSeconds(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(value * 1000).toISOString() : undefined;
}

function isoFromString(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function window(id: string, kind: UsageWindow["kind"], label: string, usedPercent: number, resetsAt?: string, mins?: number): UsageWindow {
  return { id, kind, label, usedPercent: clampPercent(usedPercent), ...(mins ? { windowDurationMins: mins } : {}), ...(resetsAt ? { resetsAt } : {}) };
}

export function unavailable(provider: ProviderLimits["provider"], checkedAt: string, reason: string): ProviderLimits {
  return { provider, available: false, checkedAt, windows: [], reason };
}

function percentFromAmounts(used: unknown, limit: unknown): number | undefined {
  const u = finite(used);
  const l = finite(limit);
  if (u === undefined || l === undefined || u < 0 || l <= 0) return undefined;
  return clampPercent((u / l) * 100);
}

const CLAUDE_WINDOWS = [
  ["five_hour", "session", "Session", SESSION_MINS],
  ["seven_day", "weekly", "Weekly", WEEK_MINS],
  ["seven_day_opus", "weekly", "Weekly · Opus", WEEK_MINS],
  ["seven_day_sonnet", "weekly", "Weekly · Sonnet", WEEK_MINS],
] as const;

// get_usage percentages are already 0-100.
export function claudeUsageResponseToLimits(response: unknown, checkedAt: string): ProviderLimits {
  const body = record(response);
  if (!body) return unavailable("claude", checkedAt, "probeFailed");
  const limits = record(body.rate_limits);
  if (body.rate_limits_available !== true || !limits) {
    return unavailable("claude", checkedAt, body.rate_limits_available === true ? "probeFailed" : "unsupported");
  }
  const windows: UsageWindow[] = [];
  for (const [id, kind, label, mins] of CLAUDE_WINDOWS) {
    const entry = record(limits[id]);
    const used = finite(entry?.utilization);
    if (used !== undefined) windows.push(window(id, kind, label, used, isoFromString(entry?.resets_at), mins));
  }
  const scoped = Array.isArray(limits.model_scoped) ? limits.model_scoped : [];
  for (const raw of scoped) {
    const entry = record(raw);
    const used = finite(entry?.utilization);
    if (typeof entry?.display_name !== "string" || used === undefined) continue;
    const id = `seven_day_${entry.display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    if (!windows.some((item) => item.id === id)) windows.push(window(id, "weekly", `Weekly · ${entry.display_name}`, used, isoFromString(entry.resets_at), WEEK_MINS));
  }
  const extra = record(limits.extra_usage);
  if (extra?.is_enabled === true) {
    const spend = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? finite(extra.utilization);
    if (spend !== undefined && spend >= 0) windows.push(window("monthly_spend", "monthly", "Monthly spend", spend));
  }
  return { provider: "claude", available: true, checkedAt, windows: sortWindows(windows) };
}

function kindForDuration(mins: number): UsageWindow["kind"] {
  if (mins >= MONTH_MINS) return "monthly";
  return mins >= WEEK_MINS ? "weekly" : "session";
}

const labelForKind = (kind: UsageWindow["kind"]) => kind === "session" ? "Session" : kind === "weekly" ? "Weekly" : "Monthly";

// primary/secondary are positions; without windowDurationMins, paid plans use 5-hour/weekly windows and Free/Go use monthly.
export function codexRateLimitsToLimits(result: unknown, checkedAt: string): ProviderLimits {
  const body = record(result);
  const snapshot = record(record(body?.rateLimitsByLimitId)?.codex) ?? record(body?.rateLimits);
  if (!snapshot) return unavailable("codex", checkedAt, "probeFailed");
  if (typeof snapshot.limitId === "string" && snapshot.limitId && snapshot.limitId !== "codex") {
    return { provider: "codex", available: true, checkedAt, windows: [] };
  }
  const monthlyPlan = snapshot.planType === "free" || snapshot.planType === "go";
  const windows: UsageWindow[] = [];
  for (const [id, fallback] of [["primary", monthlyPlan ? MONTH_MINS : SESSION_MINS], ["secondary", WEEK_MINS]] as const) {
    const entry = record(snapshot[id]);
    const used = finite(entry?.usedPercent);
    if (used === undefined) continue;
    const mins = finite(entry?.windowDurationMins) ?? fallback;
    const kind = kindForDuration(mins);
    windows.push(window(id, kind, labelForKind(kind), used, isoFromEpochSeconds(entry?.resetsAt), mins));
  }
  const individual = record(snapshot.individualLimit);
  const remaining = finite(individual?.remainingPercent);
  if (remaining !== undefined) {
    windows.push(window("individual", "monthly", "Monthly credit limit", 100 - remaining, isoFromEpochSeconds(individual?.resetsAt)));
  }
  return { provider: "codex", available: true, checkedAt, windows: sortWindows(windows) };
}

const GEMINI_WINDOWS = { "5h": ["session", "Session", SESSION_MINS], weekly: ["weekly", "Weekly", WEEK_MINS] } as const;

// agy /usage reports remaining fractions per model group, kept in its order; disabled, repeated and unknown windows are left out.
export function geminiUsageToLimits(response: unknown, checkedAt: string): ProviderLimits {
  const groups = record(response)?.groups;
  if (!Array.isArray(groups)) return unavailable("gemini", checkedAt, "probeFailed");
  const windows: UsageWindow[] = [];
  for (const rawGroup of groups) {
    const group = record(rawGroup);
    const name = typeof group?.name === "string" && group.name.trim() ? group.name.trim() : "Gemini";
    const own: UsageWindow[] = [];
    for (const rawBucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const bucket = record(rawBucket);
      const remaining = finite(bucket?.remaining_fraction);
      const spec = typeof bucket?.window === "string" && Object.hasOwn(GEMINI_WINDOWS, bucket.window)
        ? GEMINI_WINDOWS[bucket.window as keyof typeof GEMINI_WINDOWS] : undefined;
      if (!bucket || bucket.disabled === true || typeof bucket.id !== "string" || !bucket.id || remaining === undefined || !spec) continue;
      if (windows.some((item) => item.id === bucket.id) || own.some((item) => item.id === bucket.id)) continue;
      const resetsAt = isoFromString(bucket.reset_time);
      const [kind, label, mins] = spec;
      const used = (1 - Math.max(0, Math.min(1, remaining))) * 100;
      own.push(window(bucket.id, kind, `${name} · ${label}`, used, resetsAt && Date.parse(resetsAt) > 0 ? resetsAt : undefined, mins));
    }
    windows.push(...sortWindows(own));
  }
  return { provider: "gemini", available: true, checkedAt, windows };
}
