import { z } from "zod";
import { DOWNLOAD_STATUSES, NOTE_SYNC_STATUSES, PROVIDER_ERROR_KINDS, TRIAGE_STATUSES } from "./sql";

export const ProviderIdSchema = z.enum(["google", "anthropic", "codex"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ProviderRoleSchema = z.enum(["default", "untrusted_content"]);
export type ProviderRole = z.infer<typeof ProviderRoleSchema>;

export const TaskKindSchema = z.enum([
  "dictation_cleanup",
  "classification",
  "synthesis",
  "speech_distill",
]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

// Tool-free providers eligible for untrusted transcripts, previews, and speech distillation
export const TOOL_FREE_PROVIDERS: readonly ProviderId[] = ["anthropic"];

export const OutputModeSchema = z.enum([
  "paste_at_cursor",
  "paste_and_send",
  "copy_clipboard",
  "voice_dispatch",
]);
export type OutputMode = z.infer<typeof OutputModeSchema>;

export const DictationModeSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string().min(1),
  prompt: z.string().default(""),
  output: OutputModeSchema.default("paste_at_cursor"),
  stt_model: z.string().min(1).optional(),
  smart_spacing: z.boolean().optional(),
  smart_capitalization: z.boolean().optional(),
  apps: z.array(z.string()).default([]),
});
export type DictationMode = z.infer<typeof DictationModeSchema>;

const DefaultModes = [
  { id: "verbatim", name: "Verbatim", prompt: "", output: "paste_at_cursor" as const, apps: [] },
  {
    id: "clean-prose",
    name: "Clean Prose",
    prompt: "Remove filler words and fix punctuation while preserving meaning and tone.",
    output: "paste_at_cursor" as const,
    apps: [],
  },
  {
    id: "assistant-command",
    name: "Assistant Command",
    prompt: "",
    output: "voice_dispatch" as const,
    apps: [],
  },
];

function providerDefSchema(defaultModel: string, defaultCli: string, defaultTimeout: number) {
  return z.object({
    model: z.string().min(1).default(defaultModel),
    cli_path: z.string().min(1).default(defaultCli),
    timeout_sec: z.number().int().min(10).max(900).default(defaultTimeout),
    enabled: z.boolean().default(true),
  });
}

export const ConfigSchema = z.object({
  version: z.literal(1),
  roots: z
    .object({
      privat: z.string().min(1).default("~/Privat"),
      projects: z.string().min(1).default("~/Projects"),
      extra: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
  self_label: z.string().min(1).default("Me"),
  app: z
    .object({
      open_at_login: z.boolean().default(true),
      show_in_dock: z.boolean().default(false),
      sound_cues: z.boolean().default(true),
    })
    .prefault({}),
  dictation: z
    .object({
      region: z.enum(["us", "eu", "jp", "in"]).default("us"),
      model: z.string().min(1).default("stt-rt-v6"),
      languages: z.array(z.string().min(2)).min(1).default(["en", "de"]),
      custom_terms: z.array(z.string().min(1)).default([]),
      default_mode_id: z.string().min(1).default("verbatim"),
      hotkey: z.string().min(1).default("CommandOrControl+Shift+Space"),
      mic_device_id: z.string().min(1).default("default"),
      smart_spacing: z.boolean().default(true),
      smart_capitalization: z.boolean().default(true),
      cleanup_deadline_ms: z.number().int().min(500).max(15000).default(2500),
      paste_restore_delay_ms: z.number().int().min(100).max(2000).default(300),
      paste_enter_delay_ms: z.number().int().min(30).max(1000).default(100),
      word_replacements: z
        .array(
          z.object({
            from: z.string().min(1),
            to: z.string(),
            case_sensitive: z.boolean().default(false),
          }),
        )
        .default([]),
      modes: z.array(DictationModeSchema).min(1).default(DefaultModes),
    })
    .prefault({}),
  providers: z
    .object({
      cooldown_sec: z.number().int().min(5).default(60),
      quota_cooldown_sec: z.number().int().min(30).default(900),
      roles: z
        .object({
          default: z.array(ProviderIdSchema).min(1).default(["google", "anthropic", "codex"]),
          untrusted_content: z.array(ProviderIdSchema).min(1).default(["anthropic"]),
        })
        .prefault({}),
      definitions: z
        .object({
          google: providerDefSchema("gemini-4-hydrogen-medium", "agy", 120).prefault({}),
          anthropic: providerDefSchema("claude-opus-5-5", "claude", 240).prefault({}),
          codex: providerDefSchema("gpt-6.2-sol", "codex", 240).prefault({}),
        })
        .prefault({}),
    })
    .prefault({}),
  openwhispr: z
    .object({
      enabled: z.boolean().default(false),
      db_path: z
        .string()
        .min(1)
        .default("~/Library/Application Support/open-whispr/transcriptions.db"),
      folder_id: z.number().int().positive().nullable().default(null),
      space_id: z.number().int().positive().nullable().default(null),
      account_id: z.string().nullable().default(null),
      meetings_folder: z.string().min(1).default("Meetings"),
      quiet_window_sec: z.number().int().min(10).default(60),
      min_words: z.number().int().min(1).default(50),
      poll_interval_sec: z.number().int().min(2).default(10),
      max_attempts: z.number().int().min(1).max(10).default(3),
    })
    .prefault({}),
  downloads: z
    .object({
      enabled: z.boolean().default(false),
      dir: z.string().min(1).default("~/Downloads"),
      settle_sec: z.number().int().min(1).default(2),
      reconcile_interval_sec: z.number().int().min(5).default(30),
      ignore_extensions: z
        .array(z.string())
        .default([
          ".crdownload",
          ".part",
          ".download",
          ".tmp",
          ".opdownload",
          ".dmg",
          ".pkg",
          ".app",
          ".iso",
        ]),
      min_confidence: z.number().min(0).max(1).default(0.75),
      max_preview_chars: z.number().int().min(200).max(10000).default(2000),
    })
    .prefault({}),
  router: z
    .object({
      min_confidence: z.number().min(0).max(1).default(0.85),
    })
    .prefault({}),
  talkback: z
    .object({
      mode: z.enum(["speak", "toast", "off"]).default("speak"),
      hook_mode: z.enum(["toast", "speak", "off"]).default("toast"),
      provider: z.enum(["macos_say", "elevenlabs"]).default("macos_say"),
      distill_max_sentences: z.number().int().min(1).max(6).default(3),
      mute_during_calls: z.boolean().default(true),
      macos_voice: z.string().min(1).optional(),
      elevenlabs: z
        .object({
          voice_id: z.string().min(1),
          model_id: z.string().min(1).default("eleven_multilingual_v2"),
        })
        .optional(),
    })
    .prefault({}),
  voice: z
    .object({
      hotkey: z.string().min(1).default("CommandOrControl+Shift+A"),
      computer_use_prefixes: z
        .array(z.string().min(1))
        .default(["computer", "screen", "desktop", "bildschirm"]),
    })
    .prefault({}),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export function validateConfig(raw: unknown): AppConfig {
  const cfg = ConfigSchema.parse(raw);

  const modeIds = new Set<string>();
  for (const mode of cfg.dictation.modes) {
    if (modeIds.has(mode.id)) {
      throw new Error(`Duplicate dictation mode id: ${mode.id}`);
    }
    modeIds.add(mode.id);
  }
  if (!modeIds.has(cfg.dictation.default_mode_id)) {
    throw new Error(`dictation.default_mode_id not found in modes: ${cfg.dictation.default_mode_id}`);
  }

  for (const providerId of cfg.providers.roles.untrusted_content) {
    if (!TOOL_FREE_PROVIDERS.includes(providerId)) {
      throw new Error(
        `Provider '${providerId}' is not eligible for untrusted_content; only tool-free providers (${TOOL_FREE_PROVIDERS.join(", ")}) are permitted`,
      );
    }
  }

  const checkRoleEnabled = (role: ProviderRole) => {
    const hasEnabled = cfg.providers.roles[role].some((id) => cfg.providers.definitions[id].enabled);
    if (!hasEnabled) {
      throw new Error(`providers.roles.${role} must contain at least one enabled provider`);
    }
  };
  checkRoleEnabled("default");
  checkRoleEnabled("untrusted_content");

  if (cfg.talkback.provider === "elevenlabs" && !cfg.talkback.elevenlabs) {
    throw new Error("talkback.elevenlabs configuration is required when talkback.provider is 'elevenlabs'");
  }

  return cfg;
}

export const ProjectRouteSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string().min(1).optional(),
  root_path: z.string().min(1),
  raw_transcripts_dir: z.string().min(1).default(".meetings/raw"),
  notes_dir: z.string().min(1).default(".meetings"),
  todos_path: z.string().min(1).default(".todos/README.md"),
  timeline_path: z.string().min(1).default(".meetings/timeline.md"),
  people: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  domains: z.array(z.string()).default([]),
  openwhispr_folders: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  download_subdirs: z.array(z.string()).default([]),
  default_download_dir: z.string().min(1).default("docs"),
  t3_project_hint: z.string().optional(),
  instructions: z.string().optional(),
});
export type ProjectRoute = z.infer<typeof ProjectRouteSchema>;

export const RoutesFileSchema = z.object({
  version: z.literal(1),
  routes: z.array(ProjectRouteSchema),
});
export type RoutesFile = z.infer<typeof RoutesFileSchema>;

function assertSafeRelativeSubpath(rel: string, label: string): void {
  if (rel.startsWith("/") || rel.startsWith("~")) {
    throw new Error(`${label} must be relative to route.root_path: ${rel}`);
  }
  const parts = rel.split("/");
  if (parts.includes("..")) {
    throw new Error(`${label} must not traverse parent directories: ${rel}`);
  }
}

export function validateRoutes(raw: unknown): RoutesFile {
  const parsed = RoutesFileSchema.parse(raw);
  const ids = new Set<string>();
  const folders = new Set<string>();
  const tags = new Set<string>();

  for (const route of parsed.routes) {
    if (ids.has(route.id)) {
      throw new Error(`Duplicate route id: ${route.id}`);
    }
    ids.add(route.id);

    assertSafeRelativeSubpath(route.raw_transcripts_dir, `${route.id}.raw_transcripts_dir`);
    assertSafeRelativeSubpath(route.notes_dir, `${route.id}.notes_dir`);
    assertSafeRelativeSubpath(route.todos_path, `${route.id}.todos_path`);
    assertSafeRelativeSubpath(route.timeline_path, `${route.id}.timeline_path`);
    assertSafeRelativeSubpath(route.default_download_dir, `${route.id}.default_download_dir`);
    for (const sub of route.download_subdirs) {
      assertSafeRelativeSubpath(sub, `${route.id}.download_subdirs`);
    }

    for (const folder of route.openwhispr_folders) {
      const key = folder.trim().toLowerCase();
      if (folders.has(key)) {
        throw new Error(`Duplicate openwhispr_folders entry across routes: ${folder}`);
      }
      folders.add(key);
    }

    for (const tag of route.tags) {
      const key = tag.trim().toLowerCase();
      if (tags.has(key)) {
        throw new Error(`Duplicate route tag across routes: ${tag}`);
      }
      tags.add(key);
    }
  }

  return parsed;
}

export const SecretsSchema = z.object({
  soniox_api_key: z.string().min(1).optional(),
  elevenlabs_api_key: z.string().min(1).optional(),
  t3_webhook_url: z.string().url().optional(),
  t3_webhook_secret: z.string().min(1).optional(),
});
export type Secrets = z.infer<typeof SecretsSchema>;

export const SecretsStatusSchema = z.object({
  soniox: z.boolean(),
  elevenlabs: z.boolean(),
  t3_webhook: z.boolean(),
  vault_available: z.boolean(),
});
export type SecretsStatus = z.infer<typeof SecretsStatusSchema>;

export const MeetingClassificationSchema = z.object({
  project_id: z.string().min(1).nullable(),
  confidence: z.number().min(0).max(1),
  slug: z.string().min(1),
  participants: z.array(z.string()).default([]),
  one_line_summary: z.string().min(1),
  candidate_project_ids: z.array(z.string()).default([]),
  suggested_new_folder_slug: z.string().min(1),
  reason: z.string().min(1),
});
export type MeetingClassification = z.infer<typeof MeetingClassificationSchema>;

export const DownloadClassSchema = z.object({
  project_id: z.string().min(1).nullable(),
  subdir: z.string().min(1),
  suggested_filename: z.string().min(1),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
});
export type DownloadClass = z.infer<typeof DownloadClassSchema>;

export const SynthesisTodoOpSchema = z.object({
  op: z.enum(["add", "complete"]),
  match: z.string().optional(),
  section: z.string().optional(),
  text: z.string().min(1),
});

export const SynthesisOutputSchema = z.object({
  summary_md: z.string().min(1),
  timeline_entries: z.array(
    z.object({
      date: z.string().min(1),
      event: z.string().min(1),
    }),
  ),
  todo_ops: z.array(SynthesisTodoOpSchema),
});
export type SynthesisOutput = z.infer<typeof SynthesisOutputSchema>;

export const DictationCleanupSchema = z.object({
  text: z.string(),
});

export const DistillSchema = z.object({
  spoken_text: z.string().min(1),
});

export const TriageApplySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("attach"),
    project_id: z.string().min(1),
  }),
  z.object({
    action: z.literal("new_project"),
    name: z.string().min(1).max(64),
    parent: z.enum(["privat", "projects"]).default("privat"),
    git_init: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("dismiss"),
  }),
]);
export type TriageApplyRequest = z.infer<typeof TriageApplySchema>;

export const DownloadResolveSchema = z.object({
  action: z.enum(["copy", "move", "deny"]),
});
export type DownloadResolveRequest = z.infer<typeof DownloadResolveSchema>;

export const DictationStartSchema = z.object({
  modeId: z.string().min(1).optional(),
  activeAppPid: z.number().int().positive().optional(),
  activeAppBundleId: z.string().nullable().optional(),
});

export const DictationTestTextSchema = z.object({
  text: z.string().min(1),
  modeId: z.string().min(1).optional(),
  deliver: z.boolean().default(false),
});

export const MeetingsSyncSchema = z.object({
  dryRun: z.boolean().default(false),
  noteId: z.number().int().positive().optional(),
  forceResync: z.boolean().default(false),
});

export const VoiceDispatchRequestSchema = z.object({
  text: z.string().min(1),
});

export const TalkbackSpeakSchema = z.object({
  source: z.string().min(1),
  title: z.string().min(1),
  text: z.string().min(1),
});

export const TalkbackHookSchema = z.object({
  session_id: z.string().min(1).default("unknown"),
  last_assistant_message: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
});

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum(["VALIDATION_ERROR", "NOT_FOUND", "CONFLICT", "INTERNAL_ERROR"]),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const SseEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("dictation.state"),
    state: z.enum(["idle", "recording", "finishing"]),
    sessionId: z.string().nullable(),
    modeId: z.string().nullable(),
    modeName: z.string().nullable(),
  }),
  z.object({
    type: z.literal("dictation.tokens"),
    sessionId: z.string(),
    finalText: z.string(),
    interimText: z.string(),
  }),
  z.object({
    type: z.literal("dictation.completed"),
    sessionId: z.string(),
    text: z.string(),
    deliveredOutput: OutputModeSchema,
    partial: z.boolean(),
  }),
  z.object({
    type: z.literal("inbox.updated"),
    pendingCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("provider.health"),
    providerId: ProviderIdSchema,
    cooldownUntil: z.number().nullable(),
    errorKind: z.enum(PROVIDER_ERROR_KINDS).nullable(),
  }),
  z.object({
    type: z.literal("config.updated"),
  }),
  z.object({
    type: z.literal("routes.updated"),
    etag: z.string(),
  }),
  z.object({
    type: z.literal("voice.hud_alert"),
    message: z.string(),
    level: z.enum(["info", "warning", "error"]),
  }),
]);
export type SseEvent = z.infer<typeof SseEventSchema>;

export const NoteSyncStatusSchema = z.enum(NOTE_SYNC_STATUSES);
export const TriageStatusSchema = z.enum(TRIAGE_STATUSES);
export const DownloadStatusSchema = z.enum(DOWNLOAD_STATUSES);
