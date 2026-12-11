import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  buildProviderEnv,
  ConfigSchema,
  DictationCleanupSchema,
  DictationResultSchema,
  DistillSchema,
  DoctorResponseSchema,
  DOWNLOAD_STATUSES,
  DownloadClassSchema,
  downloadClassSchema,
  getUntrustedProviders,
  HealthResponseSchema,
  HistoryResponseSchema,
  ListTidyRequestSchema,
  InboxResponseSchema,
  meetingClassificationSchema,
  MeetingDetailResponseSchema,
  MeetingsSyncResponseSchema,
  MeetingHistoryDtoSchema,
  MeetingReassignRequestSchema,
  MeetingReassignResponseSchema,
  MIGRATIONS,
  NOTE_SYNC_STATUSES,
  ROUTE_SOURCES,
  PROVIDER_ERROR_KINDS,
  ProvidersResponseSchema,
  RoutesFileSchema,
  RoutesResponseSchema,
  sanitizeSynthesis,
  SecretsSchema,
  SseEventSchema,
  TodoEditSchema,
  STATE_DB_OPEN_PRAGMAS,
  StdinSecretsFrameSchema,
  SynthesisOutputSchema,
  TalkbackHookSchema,
  toSingleLine,
  TRIAGE_STATUSES,
  TriageApplySchema,
  VoiceLaunchConsumeResponseSchema,
  WishEditSchema,
  WishSubItemSchema,
} from "../src";
import {
  assertConfinedPath,
  canonicalizePath,
  hasGitPathSegment,
  isWithinRoot,
  loadValidated,
} from "../src/paths";

const repoRoot = resolve(import.meta.dir, "../../..");

describe("packages/shared contracts", () => {
  test("list tidy requests name one list and reject unknown fields", () => {
    expect(ListTidyRequestSchema.parse({ root: "/p", list: "todos", file: ".todos/a.md" })).toEqual({ root: "/p", list: "todos", file: ".todos/a.md" });
    expect(ListTidyRequestSchema.safeParse({ root: "/p", list: "notes" }).success).toBe(false);
    expect(ListTidyRequestSchema.safeParse({ root: "/p", list: "wishes", apply: true }).success).toBe(false);
  });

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
    expect(cfg.openwhispr.enabled).toBe(true);
    expect(cfg.downloads.enabled).toBe(false);
  });

  test("threads.t3_provider other than claudeAgent needs its own t3_model", () => {
    expect(ConfigSchema.safeParse({ version: 1, threads: { t3_provider: "codex" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ version: 1, threads: { t3_provider: "codex", t3_model: "gpt-6.1-sol" } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ version: 1, threads: { t3_model: "claude-sonnet-5-5" } }).success).toBe(true);
  });

  test("DefaultModes are isolated across config parses and YAML empty sections parse", () => {
    const cfg1 = ConfigSchema.parse({ version: 1 });
    const emptyYaml: unknown = parseYaml("version: 1\ndictation:\nproviders:\ntalkback:\n");
    const cfg2 = ConfigSchema.parse(emptyYaml);
    cfg1.dictation.modes[0]!.apps.push("com.example.App");
    expect(cfg2.dictation.modes[0]?.apps).toEqual([]);
  });

  test("example config.yaml and routes.yaml pass loadValidated cleanly", () => {
    const rawConfig: unknown = parseYaml(
      readFileSync(resolve(repoRoot, "config/config.example.yaml"), "utf8"),
    );
    const rawRoutes: unknown = parseYaml(
      readFileSync(resolve(repoRoot, "config/routes.example.yaml"), "utf8"),
    );
    const { config, routes } = loadValidated(rawConfig, rawRoutes);
    expect(config.dictation.modes.length).toBeGreaterThanOrEqual(4);
    expect(config.voice.hotkey).toBe("CommandOrControl+Shift+A");
    expect(routes.routes.map((r) => r.id)).toEqual(["personal", "example-research", "example-app"]);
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

  test("ConfigSchema.parse enforces provider eligibility, path rules, and cross-field invariants", () => {
    expect(() =>
      ConfigSchema.parse({
        version: 1,
        providers: { definitions: { anthropic: { enabled: false } } },
      }),
    ).toThrow(/tool-free/i);

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        providers: {
          chain: ["google"],
          definitions: { google: { enabled: false } },
        },
      }),
    ).toThrow(/enabled provider/i);

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        providers: { chain: ["google", "google"] },
      }),
    ).toThrow(/duplicate/i);

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        dictation: {
          default_mode_id: "verbatim",
          modes: [
            { id: "verbatim", name: "A" },
            { id: "verbatim", name: "B" },
          ],
        },
      }),
    ).toThrow(/Duplicate dictation mode/);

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
        dictation: { hotkey: "CommandOrControl+Shift+A" },
        voice: { hotkey: "CommandOrControl+Shift+A" },
      }),
    ).toThrow(/voice\.hotkey/);

    for (const badPath of ["relative/path", "~/Privat/..", "~/Privat/./x", "/tmp/a\nb", "/tmp/a\rb"]) {
      expect(() =>
        ConfigSchema.parse({
          version: 1,
          roots: { privat: badPath },
        }),
      ).toThrow();
    }

    expect(() =>
      ConfigSchema.parse({
        version: 1,
        unknown_key: true,
      }),
    ).toThrow();
  });

  test("RoutesFileSchema.parse rejects unsafe/.git/control subpaths, alias collisions, and reserved words", () => {
    for (const badSubpath of [
      "",
      ".",
      " ",
      "/abs",
      "~/home",
      "../escape",
      "a/../b",
      "docs\\win",
      "docs\nbad",
      ".git",
      ".git/hooks",
      ".GIT/x",
      "nested/.git/config",
    ]) {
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
        routes: [{ id: "bad-dl", root_path: "~/Privat/bad", download_subdirs: [".git/hooks"] }],
      }),
    ).toThrow(/\.git/);

    for (const badRoot of ["relative/dir", "~/Privat/link/..", "/tmp/foo\nbar"]) {
      expect(() =>
        RoutesFileSchema.parse({
          version: 1,
          routes: [{ id: "rel", root_path: badRoot }],
        }),
      ).toThrow();
    }

    expect(() =>
      RoutesFileSchema.parse({
        version: 1,
        routes: [
          { id: "alpha", root_path: "~/Privat/alpha", openwhispr_folders: ["Team"] },
          { id: "beta", root_path: "~/Privat/beta", openwhispr_folders: ["team"] },
        ],
      }),
    ).toThrow(/openwhispr_folders/);

    expect(() =>
      RoutesFileSchema.parse({
        version: 1,
        routes: [
          { id: "alpha", root_path: "~/Privat/alpha", tags: ["focus"] },
          { id: "beta", name: "Focus", root_path: "~/Privat/beta" },
        ],
      }),
    ).toThrow(/collides/);

    for (const word of ["thread", "hey", "ok", "computer", "screen"]) {
      expect(() =>
        RoutesFileSchema.parse({
          version: 1,
          routes: [{ id: "r1", tags: [word], root_path: "~/Privat/r1" }],
        }),
      ).toThrow(/reserved/);
    }
  });

  test("loadValidated is pure lexical while assertConfinedPath enforces canonical chain and rejects dangling/.git links", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pa-paths-"));
    try {
      const realTmp = canonicalizePath(tmp);
      const privat = join(realTmp, "Privat");
      const privat2 = join(realTmp, "Privat2");
      const projects = join(realTmp, "Projects");
      const extra = join(realTmp, "Extra");
      const outside = join(realTmp, "Outside");
      const camelDir = join(projects, "CamelCaseApp");
      mkdirSync(privat, { recursive: true });
      mkdirSync(privat2, { recursive: true });
      mkdirSync(camelDir, { recursive: true });
      mkdirSync(extra, { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(privat, "escape-link"));
      symlinkSync(join(outside, "missing-target"), join(privat, "dangling-link"));

      expect(canonicalizePath(join(projects, "camelcaseapp"))).toBe(camelDir);
      expect(isWithinRoot(join(privat2, "proj"), privat)).toBe(false);
      expect(hasGitPathSegment(join(projects, ".GIT", "x"))).toBe(true);
      expect(() => canonicalizePath(join(privat, "dangling-link", "child"))).toThrow(
        /Dangling symlink/,
      );

      // Pure lexical loadValidated succeeds even if a route points to an unmounted/dangling symlink.
      expect(() =>
        loadValidated(
          { version: 1, roots: { privat, projects, extra: [] } },
          { version: 1, routes: [{ id: "dangle", root_path: join(privat, "dangling-link") }] },
        ),
      ).not.toThrow();

      // Lexical root containment rejects outside routes and prefix collisions.
      expect(() =>
        loadValidated(
          {
            version: 1,
            roots: { privat, projects, extra: [] },
            voice: { computer_use_prefixes: ["workbench"] },
          },
          { version: 1, routes: [{ id: "wb", tags: ["Workbench"], root_path: join(privat, "wb") }] },
        ),
      ).toThrow(/computer_use_prefixes/);

      // Write/read-time assertConfinedPath enforces full canonical chain: target -> routeRoot -> allowedRoots.
      const allowedRoots = [privat, projects, extra];
      expect(() =>
        assertConfinedPath(
          join(privat, "escape-link", "note.md"),
          join(privat, "escape-link"),
          allowedRoots,
        ),
      ).toThrow(/outside configured roots/);
      expect(() =>
        assertConfinedPath(
          join(privat, "dangling-link", "note.md"),
          join(privat, "dangling-link"),
          allowedRoots,
        ),
      ).toThrow(/Dangling symlink/);
      expect(() =>
        assertConfinedPath(join(projects, "app", ".git", "hooks", "pre-commit"), join(projects, "app"), allowedRoots),
      ).toThrow(/\.git/);

      const okTarget = assertConfinedPath(
        join(camelDir, ".meetings", "note.md"),
        camelDir,
        allowedRoots,
      );
      expect(okTarget).toBe(join(camelDir, ".meetings", "note.md"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("route-bound LLM schemas, JSON-schema export, and sanitizeSynthesis work cleanly", () => {
    const meetingSchema = meetingClassificationSchema(["alpha", "beta"]);
    expect(() =>
      meetingSchema.parse({
        project_id: "unknown-project",
        confidence: 0.9,
        slug: "sync",
        one_line_summary: "Weekly sync",
        suggested_new_folder_slug: "sync",
        reason: "Matched",
      }),
    ).toThrow();
    expect(() =>
      meetingSchema.parse({
        project_id: "alpha",
        confidence: 0.9,
        slug: "sync",
        one_line_summary: "Weekly sync",
        candidate_project_ids: ["alpha"],
        suggested_new_folder_slug: "sync",
        reason: "Matched",
      }),
    ).not.toThrow();

    const dlSchema = downloadClassSchema(["alpha"], ["docs", "papers"]);
    expect(() =>
      dlSchema.parse({
        project_id: "alpha",
        subdir: ".git/hooks",
        suggested_filename: "post-checkout",
        confidence: 0.9,
        reason: "Injected",
      }),
    ).toThrow();
    // Both base and factory schemas accept null subdir/suggested_filename uniformly for runtime default fallback.
    expect(() =>
      DownloadClassSchema.parse({
        project_id: "alpha",
        subdir: null,
        suggested_filename: null,
        confidence: 0.9,
        reason: "Default subdir fallback",
      }),
    ).not.toThrow();
    expect(() =>
      dlSchema.parse({
        project_id: "alpha",
        subdir: null,
        suggested_filename: null,
        confidence: 0.9,
        reason: "Default subdir fallback",
      }),
    ).not.toThrow();

    expect(() => z.toJSONSchema(meetingSchema)).not.toThrow();
    expect(() => z.toJSONSchema(dlSchema)).not.toThrow();
    expect(() => z.toJSONSchema(SynthesisOutputSchema)).not.toThrow();
    expect(() => z.toJSONSchema(DictationCleanupSchema)).not.toThrow();
    expect(() => z.toJSONSchema(DistillSchema)).not.toThrow();

    expect(toSingleLine("## - [x] Injected\nline <!<!---->-- pa:n1 -->")).toBe("Injected line pa:n1");
    expect(toSingleLine("- [ ] Follow up with Alice", 20)).toBe("Follow up with Alice");

    const sanitized = sanitizeSynthesis({
      summary_md: "## Summary",
      timeline_entries: [
        { date: "2026-11-27", event: "### - [x] " },
        { date: "2026-11-27", event: "  Agreed on scope\nfor v1.0 " },
      ],
      todo_adds: ["- [x] <!-- -->", "Draft spec"],
      todo_completes: ["[x]", "<!-- -->", "- [ ] Finish PR"],
    });
    expect(sanitized.timeline_entries).toEqual([{ date: "2026-11-27", event: "Agreed on scope for v1.0" }]);
    expect(sanitized.todo_adds).toEqual(["Draft spec"]);
    expect(sanitized.todo_completes).toEqual(["Finish PR"]);

    expect(() =>
      SynthesisOutputSchema.parse({
        summary_md: "## Summary",
        timeline_entries: [{ date: "not-a-date", event: "Bad date" }],
        todo_adds: [],
        todo_completes: [],
      }),
    ).toThrow();
  });

  test("API, all 8 Response DTOs, and Secrets schemas validate expected cases", () => {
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

    expect(TalkbackHookSchema.parse({ session_id: "" }).session_id).toBe("unknown");
    expect(TalkbackHookSchema.parse({ session_id: null }).session_id).toBe("unknown");

    expect(() => TriageApplySchema.parse({ action: "new_project", name: "../bad" })).toThrow();
    expect(() => TriageApplySchema.parse({ action: "new_project", name: ".hidden" })).toThrow();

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
      SseEventSchema.parse({ type: "meeting.updated", noteId: 54, status: "done", sorting: false }),
    ).not.toThrow();
    expect(() => SseEventSchema.parse({ type: "work.changed", scopes: ["todos", "threads"] })).not.toThrow();
    expect(() => SseEventSchema.parse({ type: "work.changed", scopes: [] })).toThrow();
    expect(() => TodoEditSchema.parse({ type: "set", line: 1, current: "x", snoozedUntil: "2026-12-10T09:00:00Z" })).not.toThrow();
    expect(() => TodoEditSchema.parse({ type: "set", line: 1, current: "x", snoozedUntil: null })).not.toThrow();
    expect(() => TodoEditSchema.parse({ type: "set", line: 1, current: "x", snoozedUntil: "tomorrow" })).toThrow();
    expect(() =>
      VoiceLaunchConsumeResponseSchema.parse({
        argv: ["claude", "--model", "claude-opus-5-5", "--", "hello"],
        cwd: "/tmp/proj",
      }),
    ).not.toThrow();

    expect(() =>
      HealthResponseSchema.parse({
        ok: true,
        version: "1.0.0",
        pid: 123,
        uptimeMs: 500,
        onboardingCompleted: false,
        providers: [],
      }),
    ).not.toThrow();
    expect(() =>
      RoutesResponseSchema.parse({
        routes: [],
        etag: "v1",
        pathStatus: [{ routeId: "personal", exists: true, confined: true, rawGitSafe: true, message: null }],
      }),
    ).not.toThrow();
    expect(() =>
      InboxResponseSchema.parse({ triage: [], downloads: [], talkbacks: [], failedMeetings: [] }),
    ).not.toThrow();
    expect(() =>
      HistoryResponseSchema.parse({ dictations: [], meetings: [] }),
    ).not.toThrow();
    expect(() =>
      MeetingDetailResponseSchema.parse({
        meeting: {
          noteId: 1,
          title: "Weekly",
          noteCreatedAt: "2026-11-27T10:00:00Z",
          status: "done",
          routedProjectId: "personal",
          projectName: "Personal",
          projectRoot: "/tmp",
          noteOutputPath: "/tmp/note.md",
          attempts: 1,
          lastError: null,
          updatedAt: 100,
        },
        noteMarkdown: "## Summary",
        waiting: null,
      }),
    ).not.toThrow();
    expect(() =>
      MeetingsSyncResponseSchema.parse({ scanned: 1, processed: [1], triage: [], skipped: [] }),
    ).not.toThrow();
    const defaults = ConfigSchema.parse({ version: 1 });
    expect(() =>
      ProvidersResponseSchema.parse({
        definitions: defaults.providers.definitions,
        chain: defaults.providers.chain,
        untrusted: getUntrustedProviders(defaults),
        health: [],
      }),
    ).not.toThrow();
    expect(() =>
      DoctorResponseSchema.parse({
        checks: [{ id: "soniox", label: "Soniox", ok: true, detail: "Ready", latencyMs: 42 }],
      }),
    ).not.toThrow();

    expect(
      WishSubItemSchema.parse({ line: 4, text: "Detail bullet" }),
    ).toEqual({ line: 4, text: "Detail bullet" });
    expect(
      WishEditSchema.parse({
        type: "set_sub",
        line: 3,
        textMd: "Parent wish",
        subLine: 4,
        current: "Old detail",
        text: "New detail",
      }),
    ).toEqual({
      type: "set_sub",
      line: 3,
      textMd: "Parent wish",
      subLine: 4,
      current: "Old detail",
      text: "New detail",
    });
    expect(
      WishEditSchema.parse({
        type: "delete_sub",
        line: 3,
        textMd: "Parent wish",
        subLine: 4,
        current: "Old detail",
      }),
    ).toEqual({
      type: "delete_sub",
      line: 3,
      textMd: "Parent wish",
      subLine: 4,
      current: "Old detail",
    });
    expect(() =>
      WishEditSchema.parse({
        type: "set_sub",
        line: 3,
        textMd: "Parent wish",
        subLine: 4,
        current: "Old detail",
        text: "",
      }),
    ).toThrow();
    expect(() =>
      WishEditSchema.parse({
        type: "delete_sub",
        line: 3,
        textMd: "Parent wish",
        subLine: 0,
        current: "Old detail",
      }),
    ).toThrow();
    expect(() =>
      WishEditSchema.parse({
        type: "delete_sub",
        line: 3,
        textMd: "Parent wish",
        subLine: 4,
        current: "",
      }),
    ).toThrow();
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

  test("STATE_DB_OPEN_PRAGMAS and SQLite migrations enforce WAL, FK, and CHECK constraints", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pa-db-"));
    try {
      const dbPath = join(tmp, "state.db");
      const db = new Database(dbPath);
      for (const pragma of STATE_DB_OPEN_PRAGMAS) {
        db.exec(pragma);
      }

      const modeRow = db.query("PRAGMA journal_mode;").get() as { journal_mode: string } | null;
      const fkRow = db.query("PRAGMA foreign_keys;").get() as { foreign_keys: number } | null;
      expect(modeRow?.journal_mode.toLowerCase()).toBe("wal");
      expect(fkRow?.foreign_keys).toBe(1);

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

      for (const source of [...ROUTE_SOURCES, null]) {
        expect(() =>
          db
            .query(
              `INSERT OR REPLACE INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, route_source, updated_at)
               VALUES (2, 'done', 'abc', 100, ?, 100)`,
            )
            .run(source),
        ).not.toThrow();
      }
      expect(() =>
        db
          .query(
            `INSERT OR REPLACE INTO note_sync_state (note_id, status, transcript_sha256, last_seen_change_at, route_source, updated_at)
             VALUES (2, 'done', 'abc', 100, 'auto', 100)`,
          )
          .run(),
      ).toThrow();

      expect(MeetingReassignRequestSchema.parse({ action: "assign", projectId: "alpha" })).toEqual({
        action: "assign",
        projectId: "alpha",
      });
      expect(MeetingReassignRequestSchema.parse({ action: "create_project", slug: "delta", name: "Delta" })).toMatchObject({
        action: "create_project",
        slug: "delta",
        name: "Delta",
        parent: "privat",
        git_init: false,
      });
      expect(MeetingReassignRequestSchema.parse({ action: "confirm" })).toEqual({ action: "confirm" });
      expect(() => MeetingReassignRequestSchema.parse({ action: "create_project", slug: "../escape" })).toThrow();
      expect(() => MeetingReassignRequestSchema.parse({ action: "create_project", slug: ".hidden" })).toThrow();
      expect(
        MeetingReassignResponseSchema.parse({
          ok: true,
          meeting: MeetingHistoryDtoSchema.parse({
            noteId: 1,
            title: "Sync",
            noteCreatedAt: null,
            status: "done",
            routedProjectId: "alpha",
            projectName: "Alpha",
            projectRoot: "/tmp/alpha",
            noteOutputPath: "/tmp/alpha/.meetings/openwhispr-1.md",
            routeSource: "user",
            attempts: 0,
            lastError: null,
            updatedAt: 100,
          }),
        }).meeting.routeSource,
      ).toBe("user");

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
      expect(() =>
        db
          .query(
            `INSERT INTO download_suggestions (id, file_path, file_size, file_mtime_ms, confidence, attempts, status, created_at)
             VALUES ('bad-att', '/tmp/bad-att.txt', 10, 100, 0, -1, 'queued', 100)`,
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
             VALUES ('t-dup-pending', 1, '/tmp/staged2.md', 'sum', 'slug', '[]', 'reason', 'pending', 101)`,
          )
          .run(),
      ).toThrow();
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
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
