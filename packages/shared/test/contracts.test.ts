import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildProviderEnv,
  ConfigSchema,
  DictationResultSchema,
  DOWNLOAD_STATUSES,
  DownloadClassSchema,
  getUntrustedProviders,
  MIGRATIONS,
  NOTE_SYNC_STATUSES,
  PROVIDER_ERROR_KINDS,
  RoutesFileSchema,
  SecretsSchema,
  SseEventSchema,
  StdinSecretsFrameSchema,
  SynthesisOutputSchema,
  TalkbackHookSchema,
  TRIAGE_STATUSES,
  TriageApplySchema,
  validateConfig,
  validateRoutes,
  VoiceLaunchConsumeResponseSchema,
} from "../src";
import { canonicalizePath, validateRoutesAgainstConfig } from "../src/paths";

const repoRoot = resolve(import.meta.dir, "../../..");

describe("packages/shared contracts", () => {
  test("bare { version: 1 } config boots cleanly with complete defaults", () => {
    const cfg = ConfigSchema.parse({ version: 1 });
    expect(cfg.app.open_at_login).toBe(true);
    expect(cfg.app.show_in_dock).toBe(false);
    expect(cfg.dictation.default_mode_id).toBe("verbatim");
    expect(cfg.dictation.model).toBe("stt-rt-v6");
    expect(cfg.dictation.cleanup_deadline_ms).toBe(8000);
    expect(cfg.providers.chain).toEqual(["google", "anthropic", "codex"]);
    expect(getUntrustedProviders(cfg)).toEqual(["anthropic"]);
    expect(cfg.providers.definitions.anthropic.model).toBe("claude-opus-5-5");
    expect(cfg.talkback.pipeline).toBe("speak");
    expect(cfg.talkback.hooks).toBe("toast");
    expect(cfg.openwhispr.enabled).toBe(false);
    expect(cfg.downloads.enabled).toBe(false);
  });

  test("DefaultModes are isolated across config parses and YAML empty sections parse", () => {
    const cfg1 = ConfigSchema.parse({ version: 1 });
    const cfg2 = ConfigSchema.parse(parseYaml("version: 1\ndictation:\nproviders:\ntalkback:\n"));
    cfg1.dictation.modes[0]!.apps.push("com.example.App");
    expect(cfg2.dictation.modes[0]?.apps).toEqual([]);
  });

  test("example config.yaml and routes.yaml parse and validate cleanly", () => {
    const rawConfig = parseYaml(readFileSync(resolve(repoRoot, "config/config.example.yaml"), "utf8"));
    const cfg = validateConfig(rawConfig);
    expect(cfg.dictation.modes.length).toBeGreaterThanOrEqual(4);
    expect(cfg.voice.hotkey).toBe("CommandOrControl+Shift+A");

    const rawRoutes = parseYaml(readFileSync(resolve(repoRoot, "config/routes.example.yaml"), "utf8"));
    const routes = validateRoutes(rawRoutes);
    expect(routes.routes.map((r) => r.id)).toEqual(["personal", "example-research", "example-app"]);
    expect(() => validateRoutesAgainstConfig(routes, cfg)).not.toThrow();
  });

  test("minimal route { id, root_path } populates default directory layout", () => {
    const routes = RoutesFileSchema.parse({
      version: 1,
      routes: [{ id: "minimal", root_path: "~/Privat/minimal" }],
    });
    expect(routes.routes[0]?.raw_transcripts_dir).toBe(".meetings/raw");
    expect(routes.routes[0]?.todos_path).toBe(".todos/README.md");
    expect(routes.routes[0]?.default_download_dir).toBe("docs");
  });

  test("ConfigSchema.parse enforces provider eligibility and cross-field invariants", () => {
    expect(() =>
      ConfigSchema.parse({
        version: 1,
        providers: {
          definitions: {
            anthropic: { enabled: false },
          },
        },
      }),
    ).toThrow(/tool-free/i);

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        dictation: { default_mode_id: "nonexistent" },
      }),
    ).toThrow(/default_mode_id/);

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        talkback: { provider: "elevenlabs" },
      }),
    ).toThrow(/elevenlabs/);

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        unknown_key: true,
      }),
    ).toThrow();
  });

  test("RoutesFileSchema.parse rejects unsafe subpaths, alias collisions, and reserved words", () => {
    for (const badSubpath of ["", ".", " ", "/abs", "~/home", "../escape", "a/../b", "docs\\win"]) {
      expect(() =>
        RoutesFileSchema.parse({
          version: 1,
          routes: [{ id: "bad", root_path: "~/Privat/bad", raw_transcripts_dir: badSubpath }],
        }),
      ).toThrow();
    }

    expect(() =>
      RoutesFileSchema.parse({
        version: 1,
        routes: [
          { id: "alpha", root_path: "~/Privat/alpha", tags: ["focus"] },
          { id: "beta", name: "Focus", root_path: "~/Privat/beta" },
        ],
      }),
    ).toThrow(/collides/);

    expect(() =>
      RoutesFileSchema.parse({
        version: 1,
        routes: [{ id: "thread", root_path: "~/Privat/thread" }],
      }),
    ).toThrow(/reserved/);
  });

  test("validateRoutesAgainstConfig enforces configured roots, symlink confinement, APFS casing, and prefixes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pa-paths-"));
    try {
      const realTmp = canonicalizePath(tmp);
      const privat = join(realTmp, "Privat");
      const projects = join(realTmp, "Projects");
      const extra = join(realTmp, "Extra");
      const outside = join(realTmp, "Outside");
      const camelDir = join(projects, "CamelCaseApp");
      mkdirSync(privat, { recursive: true });
      mkdirSync(camelDir, { recursive: true });
      mkdirSync(extra, { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(privat, "escape-link"));

      // Ensure canonicalizePath recovers real APFS on-disk casing even when queried lowercase.
      expect(canonicalizePath(join(projects, "camelcaseapp"))).toBe(camelDir);

      const cfg = ConfigSchema.parse({
        version: 1,
        roots: { privat, projects, extra: [extra] },
      });

      const validRoutes = RoutesFileSchema.parse({
        version: 1,
        routes: [
          { id: "r1", root_path: join(privat, "proj-1") },
          { id: "r2", root_path: join(extra, "proj-2") },
        ],
      });
      expect(() => validateRoutesAgainstConfig(validRoutes, cfg)).not.toThrow();

      const symlinkRoutes = RoutesFileSchema.parse({
        version: 1,
        routes: [{ id: "escape", root_path: join(privat, "escape-link", "child") }],
      });
      expect(() => validateRoutesAgainstConfig(symlinkRoutes, cfg)).toThrow(/outside configured roots/);

      const prefixCfg = ConfigSchema.parse({
        version: 1,
        roots: { privat, projects, extra: [] },
        voice: { computer_use_prefixes: ["workbench"] },
      });
      const prefixCollision = RoutesFileSchema.parse({
        version: 1,
        routes: [{ id: "wb", tags: ["Workbench"], root_path: join(privat, "wb") }],
      });
      expect(() => validateRoutesAgainstConfig(prefixCollision, prefixCfg)).toThrow(/computer_use_prefixes/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("API, LLM, and Secrets schemas validate expected positive and negative cases", () => {
    expect(() => SecretsSchema.parse({ t3_webhook_url: "https://hooks.example.com/pa" })).not.toThrow();
    expect(() => SecretsSchema.parse({ t3_webhook_url: "http://127.0.0.1:4123/hook" })).not.toThrow();
    expect(() => SecretsSchema.parse({ t3_webhook_url: "http://example.com/hook" })).toThrow();
    expect(() => SecretsSchema.parse({ t3_webhook_url: "file:///etc/passwd" })).toThrow();

    expect(() =>
      StdinSecretsFrameSchema.parse({
        type: "secrets",
        secrets: { soniox_api_key: "sk-test" },
        vault_available: true,
      }),
    ).not.toThrow();

    expect(() =>
      DownloadClassSchema.parse({
        project_id: null,
        subdir: null,
        suggested_filename: null,
        confidence: 0.2,
        reason: "Unrelated flyer",
      }),
    ).not.toThrow();
    expect(() =>
      DownloadClassSchema.parse({
        project_id: "example-app",
        subdir: null,
        suggested_filename: "spec.pdf",
        confidence: 0.9,
        reason: "Missing subdir",
      }),
    ).toThrow();

    expect(() =>
      SynthesisOutputSchema.parse({
        summary_md: "## Summary",
        timeline_entries: [{ date: "2026-11-27", event: "Reviewed spec" }],
        todo_adds: ["Ship R4"],
        todo_completes: ["Fix schema"],
      }),
    ).not.toThrow();

    expect(TalkbackHookSchema.parse({ session_id: "" }).session_id).toBe("unknown");
    expect(TalkbackHookSchema.parse({ session_id: null }).session_id).toBe("unknown");

    expect(() =>
      TriageApplySchema.parse({ action: "new_project", name: "../bad" }),
    ).toThrow();
    expect(() =>
      TriageApplySchema.parse({ action: "new_project", name: ".hidden" }),
    ).toThrow();
    expect(
      TriageApplySchema.parse({ action: "new_project", name: "  Garden Plan  " }),
    ).toEqual({
      action: "new_project",
      name: "Garden Plan",
      parent: "privat",
      git_init: false,
    });

    const res = DictationResultSchema.parse({
      sessionId: "s1",
      rawText: "raw",
      processedText: "clean",
      configuredOutput: "paste_at_cursor",
      deliveredOutput: "paste_at_cursor",
      partial: false,
    });
    expect(() => SseEventSchema.parse({ type: "dictation.completed", ...res })).not.toThrow();
    expect(() =>
      SseEventSchema.parse({ type: "hud.alert", message: "Clipboard fallback", level: "warning" }),
    ).not.toThrow();
    expect(() =>
      VoiceLaunchConsumeResponseSchema.parse({
        argv: ["claude", "--model", "claude-opus-5-5", "--", "hello"],
        cwd: "/tmp/proj",
      }),
    ).not.toThrow();
  });

  test("buildProviderEnv sanitizes secrets and manages PA_TALKBACK_SUPPRESS", () => {
    const baseEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/tester",
      HTTPS_PROXY: "http://proxy.local:8080",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      CLAUDE_CONFIG_DIR: "/Users/tester/.claude",
      CODEX_HOME: "/Users/tester/.codex",
      PA_STATE_DIR: "/Users/tester/.local/state/pa",
      XDG_STATE_HOME: "/Users/tester/.local/state",
      ANTHROPIC_API_KEY: "secret-should-not-leak",
      SONIOX_API_KEY: "secret-should-not-leak",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      PA_TALKBACK_SUPPRESS: "1",
    };

    const suppressed = buildProviderEnv({ baseEnv, suppressTalkback: true });
    expect(suppressed.ANTHROPIC_API_KEY).toBeUndefined();
    expect(suppressed.SONIOX_API_KEY).toBeUndefined();
    expect(suppressed.SSH_AUTH_SOCK).toBeUndefined();
    expect(suppressed.HTTPS_PROXY).toBe("http://proxy.local:8080");
    expect(suppressed.CLAUDE_CONFIG_DIR).toBe("/Users/tester/.claude");
    expect(suppressed.PA_STATE_DIR).toBe("/Users/tester/.local/state/pa");
    expect(suppressed.PA_TALKBACK_SUPPRESS).toBe("1");

    const unsuppressed = buildProviderEnv({ baseEnv, suppressTalkback: false });
    expect(unsuppressed.PA_TALKBACK_SUPPRESS).toBeUndefined();
  });

  test("SQLite migrations apply cleanly and enforce CHECK and FK constraints", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    for (const m of MIGRATIONS) {
      db.exec(m.sql);
      db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        m.version,
        new Date().toISOString(),
      );
    }

    for (const status of NOTE_SYNC_STATUSES) {
      expect(() =>
        db
          .query(
            `INSERT OR REPLACE INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, updated_at)
             VALUES (1, ?, 'abc', 100, 100)`,
          )
          .run(status),
      ).not.toThrow();
    }
    expect(() =>
      db
        .query(
          `INSERT OR REPLACE INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, updated_at)
           VALUES (1, 'processing', 'abc', 100, 100)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .query(
          `INSERT INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, attempts, updated_at)
           VALUES (99, 'active', 'abc', 100, -1, 100)`,
        )
        .run(),
    ).toThrow();

    for (const status of DOWNLOAD_STATUSES) {
      expect(() =>
        db
          .query(
            `INSERT INTO download_suggestions (id, file_path, file_size, file_mtime_ms, confidence, status, created_at)
             VALUES (?, ?, 10, 100, 0.9, ?, 100)`,
          )
          .run(`d-${status}`, `/tmp/${status}.txt`, status),
      ).not.toThrow();
    }
    expect(() =>
      db
        .query(
          `INSERT INTO download_suggestions (id, file_path, file_size, file_mtime_ms, confidence, status, created_at)
           VALUES ('bad', '/tmp/bad.txt', 10, 100, 0.9, 'resolving', 100)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .query(
          `INSERT INTO download_suggestions (id, file_path, file_size, file_mtime_ms, confidence, status, created_at)
           VALUES ('bad-conf', '/tmp/bad-conf.txt', 10, 100, 1.5, 'pending', 100)`,
        )
        .run(),
    ).toThrow();

    for (const status of TRIAGE_STATUSES) {
      expect(() =>
        db
          .query(
            `INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
             VALUES (?, 1, '/tmp/staged.md', 'sum', 'slug', '[]', 'reason', ?, 100)`,
          )
          .run(`t-${status}`, status),
      ).not.toThrow();
    }
    expect(() =>
      db
        .query(
          `INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
           VALUES ('t-orphan', 999, '/tmp/staged.md', 'sum', 'slug', '[]', 'reason', 'pending', 100)`,
        )
        .run(),
    ).toThrow();

    for (const errKind of PROVIDER_ERROR_KINDS) {
      expect(() =>
        db
          .query(
            `INSERT OR REPLACE INTO provider_health (provider_id, last_error_kind, updated_at)
             VALUES ('google', ?, 100)`,
          )
          .run(errKind),
      ).not.toThrow();
    }

    expect(() =>
      db
        .query(
          `INSERT INTO dictation_history (id, mode_id, stt_model, configured_output, delivered_output, raw_text, processed_text, word_count, duration_ms, partial, created_at)
           VALUES ('dh-bad', 'verbatim', 'stt-rt-v6', 'paste_at_cursor', 'paste_at_cursor', 'hi', 'hi', 1, 100, 2, 100)`,
        )
        .run(),
    ).toThrow();

    expect(() =>
      db
        .query(
          `INSERT INTO deferred_talkbacks (id, source, title, raw_text, spoken_text, created_at)
           VALUES ('tb-1', 'claude_stop', 'Done', 'Raw output text', NULL, 100)`,
        )
        .run(),
    ).not.toThrow();

    db.close();
  });
});
