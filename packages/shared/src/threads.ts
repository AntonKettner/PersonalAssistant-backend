import { z } from "zod";
import { PROVIDER_RUN_STATUSES } from "./sql";

// Raw `t3 thread list --json` row (README Verified facts); unknown extra fields are ignored.
export const T3ThreadRowSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  link: z.string().nullish(),
  status: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  pinned: z.boolean().nullish(),
});
export type T3ThreadRow = z.infer<typeof T3ThreadRowSchema>;

export const T3ThreadShowSchema = z.object({
  thread: z.looseObject({
    threadId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    title: z.string().optional(),
    link: z.string().nullish(),
    status: z.string().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    activeRunId: z.string().nullish(),
    pendingRequestCount: z.number().int().nonnegative().nullish(),
    archived: z.boolean().nullish(),
  }),
  messages: z.array(z.object({ role: z.string(), runId: z.string().nullish(), text: z.string() })),
});
export type T3ThreadShow = z.infer<typeof T3ThreadShowSchema>;

export const T3SendAckSchema = z.object({ threadId: z.string().min(1), runId: z.string().nullish(), link: z.string().optional() });
export const T3StartAckSchema = z.object({ threadId: z.string().min(1), projectId: z.string().min(1), runId: z.string().nullable() });

export const THREAD_STATUSES = ["running", "waiting", "completed", "failed", "idle"] as const;
export const ThreadStatusSchema = z.enum(THREAD_STATUSES);
export type ThreadStatus = z.infer<typeof ThreadStatusSchema>;

export const ThreadSummarySchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  status: ThreadStatusSchema,
  link: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  pinned: z.boolean(),
  categoryId: z.string().nullable(),
});
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

export const ThreadCategorySchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  sortOrder: z.number().int(),
});
export type ThreadCategory = z.infer<typeof ThreadCategorySchema>;

export const BindingStatusSchema = z.enum(["verified", "unverified", "missing"]);

export const ThreadProjectSchema = z.object({
  root: z.string().min(1),
  routeId: z.string().nullable(),
  name: z.string(),
  binding: BindingStatusSchema,
  projectId: z.string().nullable(),
  reason: z.string().nullable(),
  threads: z.array(ThreadSummarySchema),
  categories: z.array(ThreadCategorySchema),
  refreshedAt: z.number().int().nullable(),
});
export type ThreadProject = z.infer<typeof ThreadProjectSchema>;

export const VoiceTargetSchema = z.object({ threadId: z.string().min(1), projectId: z.string().min(1), root: z.string().min(1), title: z.string() });
export type VoiceTarget = z.infer<typeof VoiceTargetSchema>;

export const ThreadsResponseSchema = z.object({
  available: z.boolean(),
  running: z.boolean(),
  message: z.string().nullable(),
  projects: z.array(ThreadProjectSchema),
  voiceTarget: VoiceTargetSchema.nullable(),
});
export type ThreadsResponse = z.infer<typeof ThreadsResponseSchema>;

export const ThreadMessageSchema = z.object({ role: z.string(), text: z.string() });

export const ThreadDetailResponseSchema = z.object({
  thread: ThreadSummarySchema,
  messages: z.array(ThreadMessageSchema),
});
export type ThreadDetailResponse = z.infer<typeof ThreadDetailResponseSchema>;

export const ThreadSendRequestSchema = z.object({ text: z.string().trim().min(1).max(100_000) });
export const ThreadStartRequestSchema = z.object({ root: z.string().min(1), text: z.string().trim().min(1).max(100_000) });
export const ThreadSendResponseSchema = z.object({ status: z.enum(["queued", "unknown"]), threadId: z.string().min(1).nullable(), message: z.string() });
export type ThreadSendResponse = z.infer<typeof ThreadSendResponseSchema>;

export const CategoryCreateSchema = z.object({ projectId: z.string().min(1), name: z.string().trim().min(1).max(80) });
export const CategoryPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  sortOrder: z.number().int().optional(),
});
export const CategoryAssignSchema = z.object({ categoryId: z.string().min(1).nullable() });
export const CategoriesResponseSchema = z.object({ categories: z.array(ThreadCategorySchema) });
export const VoiceTargetRequestSchema = z.object({ threadId: z.string().min(1).nullable() });

export const UsageWindowSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["session", "weekly", "monthly"]),
  label: z.string(),
  usedPercent: z.number().min(0).max(100),
  windowDurationMins: z.number().int().positive().optional(),
  resetsAt: z.string().optional(),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

export const ProviderLimitsSchema = z.object({
  provider: z.enum(["claude", "codex", "gemini"]),
  available: z.boolean(),
  checkedAt: z.string(),
  windows: z.array(UsageWindowSchema),
  reason: z.string().optional(),
});
export type ProviderLimits = z.infer<typeof ProviderLimitsSchema>;

export const UsageLimitsResponseSchema = z.object({ providers: z.array(ProviderLimitsSchema) });
export type UsageLimitsResponse = z.infer<typeof UsageLimitsResponseSchema>;

export const UsageHistoryRowSchema = z.object({
  day: z.iso.date(),
  provider: z.enum(["claude", "codex"]),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
});
export type UsageHistoryRow = z.infer<typeof UsageHistoryRowSchema>;

export const UsageHistoryQuerySchema = z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() });

export const UsageHistoryResponseSchema = z.object({ rows: z.array(UsageHistoryRowSchema), scannedAt: z.number().int().nullable() });
export type UsageHistoryResponse = z.infer<typeof UsageHistoryResponseSchema>;

export const UsageSettingsSchema = z.object({ subscriptionUsage: z.boolean(), agentUsageHistory: z.boolean() });
export type UsageSettings = z.infer<typeof UsageSettingsSchema>;
export const UsageSettingsPatchSchema = UsageSettingsSchema.partial();

export const AutomationSettingsSchema = z.object({ chatWishes: z.boolean(), meetingSync: z.boolean() });
export type AutomationSettings = z.infer<typeof AutomationSettingsSchema>;
export const AutomationSettingsPatchSchema = AutomationSettingsSchema.partial();

export const ProviderRunSchema = z.object({
  id: z.number().int().positive(),
  occurredAt: z.number().int(),
  task: z.string(),
  provider: z.string(),
  model: z.string(),
  durationMs: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  status: z.enum(PROVIDER_RUN_STATUSES),
  errorKind: z.string().nullable(),
});
export type ProviderRun = z.infer<typeof ProviderRunSchema>;

export const UsageActivityQuerySchema = z.object({
  beforeAt: z.coerce.number().int().optional(),
  beforeId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).refine((query) => (query.beforeAt === undefined) === (query.beforeId === undefined), "beforeAt and beforeId go together");

export const UsageActivityCursorSchema = z.object({ occurredAt: z.number().int(), id: z.number().int().positive() });
export const UsageActivityResponseSchema = z.object({ runs: z.array(ProviderRunSchema), nextBefore: UsageActivityCursorSchema.nullable() });
export type UsageActivityResponse = z.infer<typeof UsageActivityResponseSchema>;

// Which app feature a model call ran for; each automation is its own feature ("automation:<id>").
export const UsageFeatureSchema = z.string().regex(/^(assistant|meetings|threads|dictation|other|automation:[a-z][A-Za-z0-9_]{0,39})$/);
export type UsageFeature = "assistant" | "meetings" | "threads" | "dictation" | "other" | `automation:${string}`;

export const UsageFeatureRowSchema = z.object({
  day: z.iso.date(),
  hour: z.number().int().min(0).max(23).optional(),
  feature: UsageFeatureSchema,
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
});
export type UsageFeatureRow = z.infer<typeof UsageFeatureRowSchema>;
export const UsageFeaturesResponseSchema = z.object({ rows: z.array(UsageFeatureRowSchema) });
export type UsageFeaturesResponse = z.infer<typeof UsageFeaturesResponseSchema>;
export const UsageFeaturesQuerySchema = UsageHistoryQuerySchema.extend({ byHour: z.enum(["1"]).optional() });

// Per-token USD rates of the models asked for, from the same price table; null when a model has none.
export const UsageRatesQuerySchema = z.object({ model: z.array(z.string().min(1).max(120)).min(1).max(50) });
const RateSchema = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() });
export const UsageRatesResponseSchema = z.object({ rates: z.record(z.string(), RateSchema.nullable()) });
