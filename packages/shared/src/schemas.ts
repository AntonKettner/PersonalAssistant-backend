import { z } from "zod";
import {
  DOWNLOAD_STATUSES,
  NOTE_SYNC_STATUSES,
  PROVIDER_ERROR_KINDS,
  PROVIDER_IDS,
  type ProviderId,
  ROUTE_SOURCES,
  TRIAGE_STATUSES,
} from "./sql";
import { ItemCategorySchema } from "./todos";

export const ProviderIdSchema = z.enum(PROVIDER_IDS);
export const ProviderErrorKindSchema = z.enum(PROVIDER_ERROR_KINDS);

export const TaskKindSchema = z.enum([
  "dictation_cleanup",
  "classification",
  "synthesis",
  "speech_distill",
  "meeting_actions",
]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

// Tool-free providers eligible for untrusted transcripts, previews, and speech distillation.
export const TOOL_FREE_PROVIDERS: readonly ProviderId[] = ["anthropic"];

export const DEFAULT_COMPUTER_USE_PREFIXES = [
  "computer",
  "screen",
  "desktop",
  "bildschirm",
] as const;

export const DISPATCH_RESERVED_WORDS = [
  "thread",
  "hey",
  "ok",
  "weiter",
  "continue",
  "noch",
  ...DEFAULT_COMPUTER_USE_PREFIXES,
] as const;

export const SlugIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);

export const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((v) => {
    if (/[\x00-\x1f\x7f]/.test(v) || v !== v.trim() || v.includes("\\")) {
      return false;
    }
    if (!(v.startsWith("/") || v === "~" || v.startsWith("~/"))) {
      return false;
    }
    return !v.split("/").some((segment) => segment === "." || segment === "..");
  }, "Path must be absolute ('/') or home-relative ('~/') without control chars, '.', or '..'");

export const OutputModeSchema = z.enum([
  "paste_at_cursor",
  "paste_and_send",
  "copy_clipboard",
  "voice_dispatch",
]);
export type OutputMode = z.infer<typeof OutputModeSchema>;

export const DictationModeSchema = z
  .object({
    id: SlugIdSchema,
    name: z.string().min(1),
    prompt: z.string().default(""),
    output: OutputModeSchema.default("paste_at_cursor"),
    stt_model: z.string().min(1).optional(),
    smart_spacing: z.boolean().optional(),
    smart_capitalization: z.boolean().optional(),
    apps: z.array(z.string()).default([]),
  })
  .strict();
export type DictationMode = z.infer<typeof DictationModeSchema>;

const DefaultModes: DictationMode[] = [
  { id: "verbatim", name: "Verbatim", prompt: "", output: "paste_at_cursor", apps: [] },
  {
    id: "clean-prose",
    name: "Clean Prose",
    prompt: "Remove filler words and fix punctuation while preserving meaning and tone.",
    output: "paste_at_cursor",
    apps: [],
  },
  {
    id: "assistant-command",
    name: "Assistant Command",
    prompt: "",
    output: "voice_dispatch",
    apps: [],
  },
];

// Wraps an object section so empty YAML blocks (`null`) fall back to schema defaults.
function section<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((val) => (val === null ? undefined : val), schema);
}

const providerModelsShape = z
  .object({
    meetings: z.string().min(1).optional(),
    threads: z.string().min(1).optional(),
  })
  .strict();

const providerDefinitionShape = {
  model: z.string().min(1),
  models: providerModelsShape.optional(),
  cli_path: z.string().min(1),
  timeout_sec: z.number().int().min(10).max(900),
  enabled: z.boolean(),
};

export const ProviderDefinitionSchema = z.object(providerDefinitionShape).strict();
export type ProviderDefinition = z.infer<typeof ProviderDefinitionSchema>;

function providerDefSchema(defaultModel: string, defaultCli: string, defaultTimeout: number) {
  return section(
    z
      .object({
        model: providerDefinitionShape.model.default(defaultModel),
        models: providerModelsShape.optional(),
        cli_path: providerDefinitionShape.cli_path.default(defaultCli),
        timeout_sec: providerDefinitionShape.timeout_sec.default(defaultTimeout),
        enabled: providerDefinitionShape.enabled.default(true),
      })
      .strict()
      .prefault({}),
  );
}

export const ConfigSchema = z
  .object({
    version: z.literal(1),
    roots: section(
      z
        .object({
          privat: AbsolutePathSchema.default("~/Privat"),
          projects: AbsolutePathSchema.default("~/Projects"),
          extra: z.array(AbsolutePathSchema).default([]),
        })
        .strict()
        .prefault({}),
    ),
    self_label: z.string().min(1).default("Me"),
    app: section(
      z
        .object({
          open_at_login: z.boolean().default(true),
          show_in_dock: z.boolean().default(false),
          sound_cues: z.boolean().default(true),
        })
        .strict()
        .prefault({}),
    ),
    dictation: section(
      z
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
          cleanup_deadline_ms: z.number().int().min(500).max(15000).default(8000),
          paste_restore_delay_ms: z.number().int().min(100).max(2000).default(300),
          paste_enter_delay_ms: z.number().int().min(30).max(1000).default(100),
          word_replacements: z
            .array(
              z
                .object({
                  from: z.string().min(1),
                  to: z.string(),
                  case_sensitive: z.boolean().default(false),
                })
                .strict(),
            )
            .default([]),
          modes: z
            .array(DictationModeSchema)
            .min(1)
            .default(() => structuredClone(DefaultModes)),
        })
        .strict()
        .prefault({}),
    ),
    providers: section(
      z
        .object({
          cooldown_sec: z.number().int().min(5).default(60),
          quota_cooldown_sec: z.number().int().min(30).default(900),
          chain: z.array(ProviderIdSchema).min(1).default(["google", "anthropic", "codex"]),
          definitions: section(
            z
              .object({
                google: providerDefSchema("gemini-4-hydrogen-medium", "agy", 120),
                anthropic: providerDefSchema("claude-opus-5-5", "claude", 240),
                codex: providerDefSchema("gpt-6.2-sol", "codex", 240),
              })
              .strict()
              .prefault({}),
          ),
        })
        .strict()
        .prefault({}),
    ),
    openwhispr: section(
      z
        .object({
          enabled: z.boolean().default(true),
          db_path: AbsolutePathSchema.default(
            "~/Library/Application Support/open-whispr/transcriptions.db",
          ),
          folder_id: z.number().int().positive().nullable().default(null),
          space_id: z.number().int().positive().nullable().default(null),
          account_id: z.string().nullable().default(null),
          meetings_folder: z.string().min(1).default("Meetings"),
          quiet_window_sec: z.number().int().min(10).default(60),
          min_words: z.number().int().min(1).default(50),
          poll_interval_sec: z.number().int().min(2).default(10),
          max_attempts: z.number().int().min(1).max(10).default(3),
          bundle_ids: z.array(z.string().min(1)).min(1).default(["com.gizmolabs.openwhispr", "com.personalassistant.openwhispr"]),
        })
        .strict()
        .prefault({}),
    ),
    downloads: section(
      z
        .object({
          enabled: z.boolean().default(false),
          dir: AbsolutePathSchema.default("~/Downloads"),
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
        .strict()
        .prefault({}),
    ),
    router: section(
      z
        .object({
          min_confidence: z.number().min(0).max(1).default(0.5),
          new_project_below: z.number().min(0).max(1).default(0.1),
          discovery: z.object({
            t3: z.boolean().default(true),
            exclude: z.array(AbsolutePathSchema).default([]),
          }).strict().prefault({}),
        })
        .strict()
        .prefault({}),
    ),
    talkback: section(
      z
        .object({
          pipeline: z.enum(["speak", "toast", "off"]).default("speak"),
          hooks: z.enum(["toast", "speak", "off"]).default("toast"),
          provider: z.enum(["macos_say", "elevenlabs"]).default("macos_say"),
          distill_max_sentences: z.number().int().min(1).max(6).default(3),
          mute_during_calls: z.boolean().default(true),
          macos_voice: z.string().min(1).optional(),
          elevenlabs: z
            .object({
              voice_id: z.string().min(1),
              model_id: z.string().min(1).default("eleven_multilingual_v2"),
            })
            .strict()
            .optional(),
        })
        .strict()
        .prefault({}),
    ),
    voice: section(
      z
        .object({
          hotkey: z.string().min(1).default("CommandOrControl+Shift+A"),
          computer_use_prefixes: z
            .array(z.string().trim().min(1))
            .default(() => [...DEFAULT_COMPUTER_USE_PREFIXES]),
        })
        .strict()
        .prefault({}),
    ),
    threads: z
      .object({
        t3_cli: z.string().min(1).optional(),
        t3_base_dir: AbsolutePathSchema.optional(),
        t3_state_db: AbsolutePathSchema.optional(),
        // Provider instance and model for threads PA starts (default: Claude Opus 5.5); another provider needs its own model.
        t3_provider: z.string().min(1).optional(),
        t3_model: z.string().min(1).optional(),
      })
      .strict()
      .refine((t) => t.t3_provider === undefined || t.t3_provider === "claudeAgent" || t.t3_model !== undefined, {
        message: "t3_model is required when t3_provider is not claudeAgent",
        path: ["t3_model"],
      })
      .optional(),
    insights: section(
      z
        .object({
          subscription_usage: z.boolean().default(false),
          agent_usage_history: z.boolean().default(false),
        })
        .strict()
        .prefault({}),
    ),
    automations: section(
      z
        .object({
          chat_wishes: section(
            z
              .object({
                enabled: z.boolean().default(true),
                fold_interval_min: z.number().int().min(5).max(24 * 60).default(30),
                exclude_roots: z.array(AbsolutePathSchema).default([]),
              })
              .strict()
              .prefault({}),
          ),
        })
        .strict()
        .prefault({}),
    ),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const modeIds = new Set<string>();
    for (let i = 0; i < cfg.dictation.modes.length; i++) {
      const mode = cfg.dictation.modes[i];
      if (!mode) {
        continue;
      }
      if (modeIds.has(mode.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["dictation", "modes", i, "id"],
          message: `Duplicate dictation mode id: ${mode.id}`,
        });
      }
      modeIds.add(mode.id);
    }

    if (!modeIds.has(cfg.dictation.default_mode_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["dictation", "default_mode_id"],
        message: `dictation.default_mode_id not found in modes: ${cfg.dictation.default_mode_id}`,
      });
    }

    if (new Set(cfg.providers.chain).size !== cfg.providers.chain.length) {
      ctx.addIssue({
        code: "custom",
        path: ["providers", "chain"],
        message: "providers.chain must not contain duplicate providers",
      });
    }

    if (!cfg.providers.chain.some((id) => cfg.providers.definitions[id].enabled)) {
      ctx.addIssue({
        code: "custom",
        path: ["providers", "chain"],
        message: "providers.chain must contain at least one enabled provider",
      });
    }

    if (getUntrustedProviders(cfg).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["providers", "definitions"],
        message: `At least one tool-free provider (${TOOL_FREE_PROVIDERS.join(", ")}) must be enabled for untrusted content`,
      });
    }

    if (cfg.talkback.provider === "elevenlabs" && !cfg.talkback.elevenlabs) {
      ctx.addIssue({
        code: "custom",
        path: ["talkback", "elevenlabs"],
        message:
          "talkback.elevenlabs configuration is required when talkback.provider is 'elevenlabs'",
      });
    }

    if (cfg.dictation.hotkey.trim().toLowerCase() === cfg.voice.hotkey.trim().toLowerCase()) {
      ctx.addIssue({
        code: "custom",
        path: ["voice", "hotkey"],
        message: "voice.hotkey must not equal dictation.hotkey",
      });
    }
  });

export type AppConfig = z.infer<typeof ConfigSchema>;

// Returns enabled providers permitted to process untrusted transcripts, previews, or TTS text.
export function getUntrustedProviders(cfg: Pick<AppConfig, "providers">): ProviderId[] {
  return TOOL_FREE_PROVIDERS.filter((id) => cfg.providers.definitions[id].enabled);
}

export function validateConfig(raw: unknown): AppConfig {
  return ConfigSchema.parse(raw);
}

export function validateRelativeSubpath(rel: string): string | null {
  if (/[\x00-\x1f\x7f]/.test(rel)) {
    return "must not contain control characters";
  }
  if (rel.trim().length === 0 || rel !== rel.trim()) {
    return "must not be empty or contain leading/trailing whitespace";
  }
  if (rel === ".") {
    return "must not be '.'";
  }
  if (rel.startsWith("/") || rel.startsWith("~")) {
    return "must be relative to route.root_path";
  }
  if (rel.includes("\\")) {
    return "must use '/' separators";
  }
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    return "must not contain empty, '.', or '..' path segments";
  }
  if (parts.some((p) => p.toLowerCase() === ".git")) {
    return "must not target '.git' administrative directories";
  }
  return null;
}

export const ProjectRouteSchema = z
  .object({
    id: SlugIdSchema,
    name: z.string().min(1).optional(),
    root_path: AbsolutePathSchema,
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
  })
  .strict();
export type ProjectRoute = z.infer<typeof ProjectRouteSchema>;

export const RoutesFileSchema = z
  .object({
    version: z.literal(1),
    routes: z.array(ProjectRouteSchema),
  })
  .strict()
  .superRefine((parsed, ctx) => {
    const ids = new Set<string>();
    const folders = new Set<string>();
    const aliasOwner = new Map<string, string>();
    const reserved = new Set<string>(DISPATCH_RESERVED_WORDS);

    const checkRelative = (value: string, path: (string | number)[]) => {
      const err = validateRelativeSubpath(value);
      if (err) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Invalid route subpath '${value}': ${err}`,
        });
      }
    };

    const registerAlias = (rawAlias: string, routeId: string, path: (string | number)[]) => {
      const key = rawAlias.trim().toLowerCase();
      if (key.length === 0) {
        ctx.addIssue({
          code: "custom",
          path,
          message: "Route alias must not be blank",
        });
        return;
      }
      if (reserved.has(key)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Route alias '${rawAlias}' is a reserved dispatch keyword`,
        });
        return;
      }
      const existing = aliasOwner.get(key);
      if (existing !== undefined && existing !== routeId) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Route alias '${rawAlias}' collides between routes '${existing}' and '${routeId}'`,
        });
        return;
      }
      aliasOwner.set(key, routeId);
    };

    for (let i = 0; i < parsed.routes.length; i++) {
      const route = parsed.routes[i];
      if (!route) {
        continue;
      }
      if (ids.has(route.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", i, "id"],
          message: `Duplicate route id: ${route.id}`,
        });
      }
      ids.add(route.id);

      registerAlias(route.id, route.id, ["routes", i, "id"]);
      if (route.name !== undefined) {
        registerAlias(route.name, route.id, ["routes", i, "name"]);
      }
      for (let j = 0; j < route.tags.length; j++) {
        const tag = route.tags[j];
        if (tag !== undefined) {
          registerAlias(tag, route.id, ["routes", i, "tags", j]);
        }
      }

      checkRelative(route.raw_transcripts_dir, ["routes", i, "raw_transcripts_dir"]);
      checkRelative(route.notes_dir, ["routes", i, "notes_dir"]);
      checkRelative(route.todos_path, ["routes", i, "todos_path"]);
      checkRelative(route.timeline_path, ["routes", i, "timeline_path"]);
      checkRelative(route.default_download_dir, ["routes", i, "default_download_dir"]);
      for (let j = 0; j < route.download_subdirs.length; j++) {
        const sub = route.download_subdirs[j];
        if (sub !== undefined) {
          checkRelative(sub, ["routes", i, "download_subdirs", j]);
        }
      }

      for (let j = 0; j < route.openwhispr_folders.length; j++) {
        const folder = route.openwhispr_folders[j];
        if (folder === undefined) {
          continue;
        }
        const key = folder.trim().toLowerCase();
        if (key.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["routes", i, "openwhispr_folders", j],
            message: "openwhispr_folders entry must not be blank",
          });
          continue;
        }
        if (folders.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["routes", i, "openwhispr_folders", j],
            message: `Duplicate openwhispr_folders entry across routes: ${folder}`,
          });
        }
        folders.add(key);
      }
    }
  });
export type RoutesFile = z.infer<typeof RoutesFileSchema>;

export function validateRoutes(raw: unknown): RoutesFile {
  return RoutesFileSchema.parse(raw);
}

export function isAllowedWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") {
      return true;
    }
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]"
      );
    }
    return false;
  } catch {
    return false;
  }
}

export const SecretsSchema = z
  .object({
    soniox_api_key: z.string().min(1).optional(),
    elevenlabs_api_key: z.string().min(1).optional(),
    t3_webhook_url: z
      .string()
      .url()
      .refine(
        isAllowedWebhookUrl,
        "t3_webhook_url must use https: (or http: only for localhost/loopback)",
      )
      .optional(),
    t3_webhook_secret: z.string().min(1).optional(),
  })
  .strict();
export type Secrets = z.infer<typeof SecretsSchema>;

export const SecretsStatusSchema = z.object({
  soniox: z.boolean(),
  elevenlabs: z.boolean(),
  t3_webhook: z.boolean(),
  vault_available: z.boolean(),
});
export type SecretsStatus = z.infer<typeof SecretsStatusSchema>;

export const StdinSecretsFrameSchema = z
  .object({
    type: z.literal("secrets"),
    secrets: SecretsSchema,
    vault_available: z.boolean(),
  })
  .strict();
export type StdinSecretsFrame = z.infer<typeof StdinSecretsFrameSchema>;

// Sanitizes untrusted LLM single-line fields against HTML comments, headings, and fake checkboxes.
export function toSingleLine(text: string, max = 300): string {
  let clean = text.replace(/\s+/g, " ").trim();
  while (clean.includes("<!--") || clean.includes("-->")) {
    clean = clean.replace(/<!--|-->/g, "");
  }
  clean = clean.replace(/\s+/g, " ").trim();
  let prev = "";
  while (clean !== prev) {
    prev = clean;
    clean = clean
      .replace(/^#+\s*/, "")
      .replace(/^[-*+]\s+(?:\[[ /xX-]\]\s*)?/, "")
      .replace(/^\[[ /xX-]\]\s*/, "")
      .trim();
  }
  return clean.slice(0, max).trim();
}

function nullableStringEnum(values: readonly string[]) {
  const unique = [...new Set(values)];
  const [first, ...rest] = unique;
  if (first === undefined) {
    return z.null();
  }
  return z.enum([first, ...rest]).nullable();
}

export const MAX_MEETING_CANDIDATES = 20;

export const MeetingClassificationSchema = z.object({
  project_id: z.string().min(1).nullable(),
  confidence: z.number().min(0).max(1),
  slug: SlugIdSchema,
  participants: z.array(z.string().min(1).max(120)).max(50).default([]),
  one_line_summary: z.string().min(1).max(400),
  candidate_project_ids: z.array(z.string().min(1)).max(MAX_MEETING_CANDIDATES).default([]),
  suggested_new_folder_slug: SlugIdSchema,
  reason: z.string().min(1).max(400),
});
export type MeetingClassification = z.infer<typeof MeetingClassificationSchema>;

// Builds a JSON-schema-safe meeting classification schema bounded to known route IDs.
export function meetingClassificationSchema(routeIds: readonly string[]) {
  const uniqueIds = [...new Set(routeIds)];
  const [first, ...rest] = uniqueIds;
  return z.object({
    project_id: nullableStringEnum(uniqueIds),
    confidence: z.number().min(0).max(1),
    slug: SlugIdSchema,
    participants: z.array(z.string().min(1).max(120)).max(50).default([]),
    one_line_summary: z.string().min(1).max(400),
    candidate_project_ids:
      first === undefined
        ? z.array(z.never()).max(0).default([])
        : z.array(z.enum([first, ...rest])).max(MAX_MEETING_CANDIDATES).default([]),
    suggested_new_folder_slug: SlugIdSchema,
    reason: z.string().min(1).max(400),
  });
}

export const DownloadClassSchema = z.object({
  project_id: z.string().min(1).nullable(),
  subdir: z.string().min(1).nullable(),
  suggested_filename: z.string().min(1).nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1).max(400),
});
export type DownloadClass = z.infer<typeof DownloadClassSchema>;

// Builds a JSON-schema-safe download classification schema bounded to route IDs and allowed subdirs.
export function downloadClassSchema(
  routeIds: readonly string[],
  allowedSubdirs?: readonly string[],
) {
  const subdirSchema =
    allowedSubdirs !== undefined
      ? nullableStringEnum(allowedSubdirs)
      : z.string().min(1).max(200).nullable();
  return z.object({
    project_id: nullableStringEnum(routeIds),
    subdir: subdirSchema,
    suggested_filename: z.string().min(1).max(200).nullable(),
    confidence: z.number().min(0).max(1),
    reason: z.string().min(1).max(400),
  });
}

// Builds a JSON-schema-safe parent-suggestion schema bounded to candidate project IDs.
export function parentSuggestionSchema(candidateIds: readonly string[]) {
  return z.object({
    parent_id: nullableStringEnum(candidateIds),
    confidence: z.number().min(0).max(1),
    reason: z.string().min(1).max(300),
  });
}

export const SynthesisOutputSchema = z.object({
  summary_md: z.string().min(1).max(32000),
  timeline_entries: z
    .array(
      z.object({
        date: z.iso.date(),
        event: z.string().min(1).max(400),
      }),
    )
    .max(50),
  todo_adds: z.array(z.string().min(1).max(400)).max(50),
  todo_completes: z.array(z.string().min(1).max(400)).max(50),
});
export type SynthesisOutput = z.infer<typeof SynthesisOutputSchema>;

// Sanitizes untrusted synthesis fields and drops items that reduce to empty strings.
export function sanitizeSynthesis(output: SynthesisOutput): SynthesisOutput {
  return {
    summary_md: output.summary_md,
    timeline_entries: output.timeline_entries
      .map((entry) => ({
        date: entry.date,
        event: toSingleLine(entry.event),
      }))
      .filter((entry) => entry.event.length > 0),
    todo_adds: output.todo_adds.map((t) => toSingleLine(t)).filter((t) => t.length > 0),
    todo_completes: output.todo_completes.map((t) => toSingleLine(t)).filter((t) => t.length > 0),
  };
}

export const DictationCleanupSchema = z.object({
  text: z.string(),
});
export type DictationCleanup = z.infer<typeof DictationCleanupSchema>;

export const DistillSchema = z.object({
  spoken_text: z.string().min(1),
});
export type DistillOutput = z.infer<typeof DistillSchema>;

export const TriageApplySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("attach"),
    project_id: z.string().min(1),
  }),
  z.object({
    action: z.literal("merge"),
    project_id: z.string().min(1),
  }),
  z.object({
    action: z.literal("new_project"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (v) => !v.includes("/") && !v.includes("\\") && !v.includes("\0") && !v.startsWith("."),
        "Project name must not contain slashes, null bytes, or start with '.'",
      ),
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
export type DictationStartRequest = z.infer<typeof DictationStartSchema>;

export const DictationTestTextSchema = z.object({
  text: z.string().min(1),
  modeId: z.string().min(1).optional(),
  deliver: z.boolean().default(false),
});
export type DictationTestTextRequest = z.infer<typeof DictationTestTextSchema>;

export const DictationResultSchema = z.object({
  sessionId: z.string(),
  rawText: z.string(),
  processedText: z.string(),
  configuredOutput: OutputModeSchema,
  deliveredOutput: OutputModeSchema,
  partial: z.boolean(),
});
export type DictationResult = z.infer<typeof DictationResultSchema>;

export const MeetingsSyncSchema = z.object({
  dryRun: z.boolean().default(false),
  noteId: z.number().int().positive().optional(),
  forceResync: z.boolean().default(false),
  reextract: z.boolean().optional(),
});
export type MeetingsSyncRequest = z.infer<typeof MeetingsSyncSchema>;

export const VoiceDispatchRequestSchema = z.object({
  text: z.string().min(1),
});
export type VoiceDispatchRequest = z.infer<typeof VoiceDispatchRequestSchema>;

export const DispatchThreadSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  root: z.string().min(1),
  created: z.boolean(),
});
export type DispatchThread = z.infer<typeof DispatchThreadSchema>;

export const VoiceDispatchResponseSchema = z.object({
  route: z.string().nullable(),
  status: z.enum(["queued", "launched", "rejected", "unknown"]),
  message: z.string(),
  thread: DispatchThreadSchema.optional(),
});
export type VoiceDispatchResponse = z.infer<typeof VoiceDispatchResponseSchema>;

export const VoiceLaunchConsumeResponseSchema = z.object({
  argv: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1),
});
export type VoiceLaunchConsumeResponse = z.infer<typeof VoiceLaunchConsumeResponseSchema>;

export const TalkbackSpeakSchema = z.object({
  source: z.string().min(1),
  title: z.string().min(1),
  text: z.string().min(1),
});
export type TalkbackSpeakRequest = z.infer<typeof TalkbackSpeakSchema>;

export const TalkbackHookSchema = z.object({
  session_id: z.preprocess(
    (val) => (typeof val === "string" && val.trim().length > 0 ? val.trim() : "unknown"),
    z.string().min(1),
  ),
  last_assistant_message: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
});
export type TalkbackHookPayload = z.infer<typeof TalkbackHookSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum(["VALIDATION_ERROR", "FORBIDDEN", "SANDBOXED", "NOT_FOUND", "CONFLICT", "PAYLOAD_TOO_LARGE", "UNAVAILABLE", "INTERNAL_ERROR"]),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const NoteSyncStatusSchema = z.enum(NOTE_SYNC_STATUSES);
export const RouteSourceSchema = z.enum(ROUTE_SOURCES);
export const TriageStatusSchema = z.enum(TRIAGE_STATUSES);
export const DownloadStatusSchema = z.enum(DOWNLOAD_STATUSES);

// Compiled API response DTOs for array-bearing UI endpoints and health probing.
export const ProviderHealthDtoSchema = z.object({
  providerId: ProviderIdSchema,
  cooldownUntil: z.number().int().nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastErrorKind: ProviderErrorKindSchema.nullable(),
  lastErrorMessage: z.string().nullable(),
  lastSuccessAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
});
export type ProviderHealthDto = z.infer<typeof ProviderHealthDtoSchema>;

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  pid: z.number().int().positive(),
  uptimeMs: z.number().nonnegative(),
  onboardingCompleted: z.boolean(),
  providers: z.array(ProviderHealthDtoSchema).default([]),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const RoutePathStatusSchema = z.object({
  routeId: z.string().min(1),
  exists: z.boolean(),
  confined: z.boolean(),
  rawGitSafe: z.boolean(),
  message: z.string().nullable(),
});
export type RoutePathStatus = z.infer<typeof RoutePathStatusSchema>;

export const RoutesResponseSchema = z.object({
  routes: z.array(ProjectRouteSchema),
  etag: z.string().min(1),
  pathStatus: z.array(RoutePathStatusSchema),
});
export type RoutesResponse = z.infer<typeof RoutesResponseSchema>;

export const MeetingProjectSummarySchema = z.object({ id: z.string(), name: z.string() });
export const MeetingsProjectsResponseSchema = z.object({
  projects: z.array(MeetingProjectSummarySchema.extend({ source: z.enum(["config", "discovered"]) })),
});
export type MeetingsProjectsResponse = z.infer<typeof MeetingsProjectsResponseSchema>;

export const MeetingsDryRunSchema = z.object({ limit: z.int().positive().optional() }).strict();
export type MeetingsDryRunRequest = z.infer<typeof MeetingsDryRunSchema>;

const MeetingRoutingDecisionSchema = z.enum(["auto", "inbox", "new_project"]);
export type MeetingRoutingDecision = z.infer<typeof MeetingRoutingDecisionSchema>;

export const MeetingsDryRunResponseSchema = z.object({
  results: z.array(z.object({
    noteId: z.int().positive(),
    title: z.string(),
    decision: MeetingRoutingDecisionSchema,
    projectId: z.string().nullable(),
    confidence: z.number().min(0).max(1),
    candidates: z.array(MeetingProjectSummarySchema),
  })),
});
export type MeetingsDryRunResponse = z.infer<typeof MeetingsDryRunResponseSchema>;

export const ListTidyRequestSchema = z.object({
  root: z.string().min(1),
  list: z.enum(["wishes", "todos"]),
  file: z.string().min(1).optional(),
}).strict();
export type ListTidyRequest = z.infer<typeof ListTidyRequestSchema>;

// A proposed rewrite of one list file into the content rules; nothing is written until the caller saves `text` at `revision`.
export const ListTidyResponseSchema = z.object({
  path: z.string(),
  file: z.string(),
  revision: z.string(),
  changed: z.boolean(),
  text: z.string(),
  diff: z.string(),
});
export type ListTidyResponse = z.infer<typeof ListTidyResponseSchema>;

export const ListCategorizeRequestSchema = z.object({
  items: z.array(z.object({ key: z.string().min(1).max(80), text: z.string().min(1).max(2000) })).min(1).max(100),
}).strict();
export type ListCategorizeRequest = z.infer<typeof ListCategorizeRequestSchema>;

export const ListCategorizeResponseSchema = z.object({
  categories: z.array(z.object({ key: z.string(), category: ItemCategorySchema.nullable() })),
});
export type ListCategorizeResponse = z.infer<typeof ListCategorizeResponseSchema>;

export const TriageKindSchema = z.enum(["choose_project", "review_new_project"]);
export type TriageKind = z.infer<typeof TriageKindSchema>;

export const TriageItemDtoSchema = z.object({
  id: z.string().min(1),
  noteId: z.number().int().positive(),
  summary: z.string(),
  suggestedNewFolderSlug: z.string(),
  candidateProjectIds: z.array(z.string()),
  kind: TriageKindSchema,
  title: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  candidates: z.array(MeetingProjectSummarySchema),
  filedProjectId: z.string().nullable(),
  reason: z.string(),
  status: TriageStatusSchema,
  createdAt: z.number().int(),
});
export type TriageItemDto = z.infer<typeof TriageItemDtoSchema>;

export const DownloadSuggestionDtoSchema = z.object({
  id: z.string().min(1),
  filePath: z.string(),
  fileSize: z.number().int().nonnegative(),
  whereFrom: z.string().nullable(),
  suggestedProjectId: z.string().nullable(),
  suggestedDestDir: z.string().nullable(),
  suggestedFilename: z.string().nullable(),
  resolvedPath: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().nullable(),
  status: DownloadStatusSchema,
  createdAt: z.number().int(),
});
export type DownloadSuggestionDto = z.infer<typeof DownloadSuggestionDtoSchema>;

export const DeferredTalkbackDtoSchema = z.object({
  id: z.string().min(1),
  source: z.string(),
  title: z.string(),
  rawText: z.string(),
  spokenText: z.string().nullable(),
  createdAt: z.number().int(),
});
export type DeferredTalkbackDto = z.infer<typeof DeferredTalkbackDtoSchema>;

export const MEETING_WAITING_REASONS = ["sorting", "recording", "too_short", "quiet_window", "retry_scheduled", "paused", "queued"] as const;
export const MeetingWaitingSchema = z.object({
  reason: z.enum(MEETING_WAITING_REASONS),
  wordCount: z.number().int().nonnegative().nullable(),
  minWords: z.number().int().nonnegative().nullable(),
  readyAt: z.number().int().nullable(),
});
export type MeetingWaiting = z.infer<typeof MeetingWaitingSchema>;

export const MeetingHistoryDtoSchema = z.object({
  noteId: z.number().int().positive(),
  title: z.string().nullable(),
  noteCreatedAt: z.string().nullable(),
  status: NoteSyncStatusSchema,
  routedProjectId: z.string().nullable(),
  projectName: z.string().nullable(),
  projectRoot: z.string().nullable(),
  noteOutputPath: z.string().nullable(),
  routeSource: RouteSourceSchema.nullable().default(null),
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  updatedAt: z.number().int(),
  /** Not filed because the user chose "Don't file"; it can still be filed by hand (reassign). */
  dismissed: z.boolean().default(false),
});
export type MeetingHistoryDto = z.infer<typeof MeetingHistoryDtoSchema>;

const ReassignProjectLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (v) => !v.includes("/") && !v.includes("\\") && !v.includes("\0") && !v.startsWith("."),
    "Project name must not contain slashes, null bytes, or start with '.'",
  );

export const MeetingReassignRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("assign"),
    projectId: z.string().min(1),
  }),
  z.object({
    action: z.literal("create_project"),
    slug: ReassignProjectLabelSchema,
    name: ReassignProjectLabelSchema.optional(),
    parent: z.enum(["privat", "projects"]).default("privat"),
    git_init: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("confirm"),
  }),
]);
export type MeetingReassignRequest = z.infer<typeof MeetingReassignRequestSchema>;

export const MeetingReassignResponseSchema = z.object({
  ok: z.literal(true),
  meeting: MeetingHistoryDtoSchema,
  warning: z.string().optional(),
});
export type MeetingReassignResponse = z.infer<typeof MeetingReassignResponseSchema>;

export const InboxResponseSchema = z.object({
  triage: z.array(TriageItemDtoSchema),
  downloads: z.array(DownloadSuggestionDtoSchema),
  talkbacks: z.array(DeferredTalkbackDtoSchema),
  failedMeetings: z.array(MeetingHistoryDtoSchema),
});
export type InboxResponse = z.infer<typeof InboxResponseSchema>;

export const MeetingDetailResponseSchema = z.object({
  meeting: MeetingHistoryDtoSchema,
  noteMarkdown: z.string().nullable(),
  waiting: MeetingWaitingSchema.nullable(),
});
export type MeetingDetailResponse = z.infer<typeof MeetingDetailResponseSchema>;

export const TodoResponsibilitySchema = z.enum(["mine", "waiting_on"]);

const WishIdTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const todoEditText = z.string().min(1).max(2000);
const todoNoteText = z.string().max(2000).nullable();
// Who an item waits on ("" for someone unnamed); null clears it. Waiting for the user excludes it.
const waitingOnEdit = z.string().max(80).regex(/^[^\x00-\x1f\x7f\uFFFD]*$/).refine((name) => name.isWellFormed()).nullable().optional();
const waitingExclusive = (edit: { waitingOnUser?: boolean; waitingOn?: string | null }) =>
  !(edit.waitingOnUser === true && typeof edit.waitingOn === "string");
export const TodoEditSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("set"),
      line: z.int().positive(),
      current: z.string().min(1),
      done: z.boolean().optional(),
      status: z.enum(["open", "partly", "done", "parked"]).optional(),
      text: todoEditText.optional(),
      note: todoNoteText.optional(),
      linkedWishIds: z.array(WishIdTokenSchema).max(20).optional(),
      wishCoverage: z.enum(["full", "partial"]).optional(),
      waitingOnUser: z.boolean().optional(),
      waitingOn: waitingOnEdit,
      snoozedUntil: z.iso.datetime().nullable().optional(),
      category: ItemCategorySchema.nullable().optional(),
    })
    .refine(waitingExclusive)
    .refine(
      (edit) =>
        edit.waitingOnUser !== undefined ||
        edit.waitingOn !== undefined ||
        edit.snoozedUntil !== undefined ||
        edit.category !== undefined ||
        edit.done !== undefined ||
        edit.status !== undefined ||
        edit.text !== undefined ||
        edit.note !== undefined ||
        edit.linkedWishIds !== undefined ||
        edit.wishCoverage !== undefined,
    ),
  z.object({ type: z.literal("delete"), line: z.int().positive(), current: z.string().min(1) }),
  z.object({
    type: z.literal("add"),
    text: todoEditText,
    status: z.enum(["open", "partly", "done", "parked"]).optional(),
    note: todoNoteText.optional(),
    noteId: z.int().positive().optional(),
    linkedWishIds: z.array(WishIdTokenSchema).max(20).optional(),
    wishCoverage: z.enum(["full", "partial"]).optional(),
    category: ItemCategorySchema.nullable().optional(),
    /** The to-do it goes right after (with its sub-points); else after the file's last task. */
    after: z.object({ line: z.int().positive(), current: z.string().min(1) }).optional(),
  }),
]);
export type TodoEdit = z.infer<typeof TodoEditSchema>;

const wishEditStatusSchema = z
  .enum(["open", "partly", "done", "parked", "reopened"])
  .transform((value): "open" | "partly" | "done" | "parked" => (value === "reopened" ? "open" : value));
const wishEditText = z.string().min(1).max(2000);
const wishEditNote = z.string().max(2000).nullable();

export const WishSubItemSchema = z.object({
  line: z.int().positive(),
  text: z.string(),
});
export type WishSubItem = z.infer<typeof WishSubItemSchema>;

export const WishEditSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("set"),
    line: z.int().positive(),
    textMd: z.string(),
    status: wishEditStatusSchema.optional(),
    text: wishEditText.optional(),
    note: wishEditNote.optional(),
    waitingOnUser: z.boolean().optional(),
    waitingOn: waitingOnEdit,
    snoozedUntil: z.iso.datetime().nullable().optional(),
    category: ItemCategorySchema.nullable().optional(),
  }).refine(waitingExclusive),
  z.object({
    type: z.literal("delete"),
    line: z.int().positive(),
    textMd: z.string(),
  }),
  z.object({
    type: z.literal("add"),
    sectionLine: z.int().nonnegative().nullable(),
    status: wishEditStatusSchema,
    text: wishEditText,
    note: wishEditNote.optional(),
    category: ItemCategorySchema.nullable().optional(),
  }),
  z.object({
    type: z.literal("set_sub"),
    line: z.int().positive(),
    textMd: z.string(),
    subLine: z.int().positive(),
    current: z.string().min(1),
    text: wishEditText,
  }),
  z.object({
    type: z.literal("delete_sub"),
    line: z.int().positive(),
    textMd: z.string(),
    subLine: z.int().positive(),
    current: z.string().min(1),
  }),
]);
export type WishEditDto = z.infer<typeof WishEditSchema>;

export const ActionCategorySchema = z.enum(["codebase", "server", "infra", "research", "people"]);
export const ActionTimingBucketSchema = z.enum(["now", "later"]);
export const ActionChunkSchema = z.object({
  id: z.string(),
  category: ActionCategorySchema,
  subcategory: z.string().nullable(),
  timing: ActionTimingBucketSchema,
  timingDetail: z.string().nullable(),
  title: z.string(),
  summary: z.string(),
  todoIds: z.array(z.string()),
  todoTexts: z.array(z.string()),
  prompt: z.string(),
  canExecuteDirectly: z.boolean(),
});
export type ActionChunk = z.infer<typeof ActionChunkSchema>;

export const MeetingActionsRequestSchema = z.object({ refresh: z.boolean().optional() }).strict();
export type MeetingActionsRequest = z.infer<typeof MeetingActionsRequestSchema>;
export const MeetingActionsResponseSchema = z.object({
  noteId: z.int().positive(),
  projectId: z.string(),
  projectName: z.string(),
  projectRoot: z.string(),
  generatedAt: z.string(),
  docsUsed: z.array(z.string()),
  chunks: z.array(ActionChunkSchema),
});
export type MeetingActionsResponse = z.infer<typeof MeetingActionsResponseSchema>;

export const DictationHistoryDtoSchema = z.object({
  id: z.string().min(1),
  modeId: z.string(),
  sttModel: z.string(),
  postProvider: ProviderIdSchema.nullable(),
  activeAppBundleId: z.string().nullable(),
  configuredOutput: OutputModeSchema,
  deliveredOutput: OutputModeSchema,
  rawText: z.string(),
  processedText: z.string(),
  wordCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  partial: z.boolean(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
});
export type DictationHistoryDto = z.infer<typeof DictationHistoryDtoSchema>;

export const HistoryResponseSchema = z.object({
  dictations: z.array(DictationHistoryDtoSchema),
  /** `waiting` as `GET /api/meetings/:noteId` gives it, so a list shows why a meeting isn't filed now. */
  meetings: z.array(MeetingHistoryDtoSchema.extend({ waiting: MeetingWaitingSchema.nullable() })),
});
export type HistoryResponse = z.infer<typeof HistoryResponseSchema>;

export const MeetingsSyncResponseSchema = z.object({
  scanned: z.number().int().nonnegative(),
  processed: z.array(z.number().int().positive()),
  triage: z.array(z.number().int().positive()),
  skipped: z.array(z.number().int().positive()),
});
export type MeetingsSyncResponse = z.infer<typeof MeetingsSyncResponseSchema>;

export const ProvidersResponseSchema = z.object({
  definitions: z.object({
    google: ProviderDefinitionSchema,
    anthropic: ProviderDefinitionSchema,
    codex: ProviderDefinitionSchema,
  }),
  chain: z.array(ProviderIdSchema),
  untrusted: z.array(ProviderIdSchema),
  health: z.array(ProviderHealthDtoSchema),
});
export type ProvidersResponse = z.infer<typeof ProvidersResponseSchema>;

export const DoctorCheckDtoSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  ok: z.boolean(),
  detail: z.string(),
  latencyMs: z.number().nonnegative().optional(),
});
export type DoctorCheckDto = z.infer<typeof DoctorCheckDtoSchema>;

export const DoctorResponseSchema = z.object({
  checks: z.array(DoctorCheckDtoSchema),
});
export type DoctorResponse = z.infer<typeof DoctorResponseSchema>;

export const WorkChangeScopeSchema = z.enum(["todos", "wishes", "activity", "threads"]);
export type WorkChangeScope = z.infer<typeof WorkChangeScopeSchema>;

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
    ...DictationResultSchema.shape,
  }),
  z.object({
    type: z.literal("inbox.updated"),
    pendingCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("meeting.updated"),
    noteId: z.number().int().positive(),
    status: NoteSyncStatusSchema,
    sorting: z.boolean(),
  }),
  z.object({
    type: z.literal("provider.health"),
    providerId: ProviderIdSchema,
    cooldownUntil: z.number().nullable(),
    errorKind: ProviderErrorKindSchema.nullable(),
  }),
  z.object({
    type: z.literal("config.updated"),
  }),
  z.object({
    type: z.literal("work.changed"),
    scopes: z.array(WorkChangeScopeSchema).min(1),
  }),
  z.object({
    type: z.literal("routes.updated"),
    etag: z.string(),
  }),
  z.object({
    type: z.literal("hud.alert"),
    message: z.string(),
    level: z.enum(["info", "warning", "error"]),
  }),
]);
export type SseEvent = z.infer<typeof SseEventSchema>;
