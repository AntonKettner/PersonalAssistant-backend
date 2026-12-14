export const NOTE_SYNC_STATUSES = [
  "preexisting",
  "active",
  "done",
  "needs_triage",
  "failed",
] as const;

export type NoteSyncStatus = (typeof NOTE_SYNC_STATUSES)[number];

export const ROUTE_SOURCES = ["ai", "user"] as const;

export type RouteSource = (typeof ROUTE_SOURCES)[number];

export const TRIAGE_STATUSES = ["pending", "resolved", "dismissed"] as const;

export type TriageStatus = (typeof TRIAGE_STATUSES)[number];

export const DOWNLOAD_STATUSES = [
  "preexisting",
  "queued",
  "ignored",
  "pending",
  "copied",
  "moved",
  "denied",
  "failed",
] as const;

export type DownloadStatus = (typeof DOWNLOAD_STATUSES)[number];

export const PROVIDER_IDS = ["google", "anthropic", "codex"] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_ERROR_KINDS = [
  "quota",
  "transient",
  "unavailable",
  "invalid_output",
  "cli_missing",
] as const;

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

export const PROVIDER_RUN_STATUSES = ["ok", "error", "timeout", "cancelled"] as const;

export type ProviderRunStatus = (typeof PROVIDER_RUN_STATUSES)[number];

export const PROVIDER_RUNS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const sqlInList = (values: readonly string[]): string =>
  values.map((v) => `'${v}'`).join(",");

// Ordered PRAGMAs applied immediately upon opening state.db after acquiring backend.lock.
export const STATE_DB_OPEN_PRAGMAS = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA foreign_keys = ON;",
] as const;

export interface SqlMigration {
  version: number;
  sql: string;
}

export const MIGRATIONS: readonly SqlMigration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS note_sync_state (
        note_id INTEGER PRIMARY KEY,
        space_id INTEGER,
        account_id TEXT,
        title TEXT,
        note_created_at TEXT,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(NOTE_SYNC_STATUSES)})),
        transcript_sha256 TEXT NOT NULL,
        applied_sha256 TEXT,
        last_seen_change_at INTEGER NOT NULL,
        routed_project_id TEXT,
        raw_output_path TEXT,
        note_output_path TEXT,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        next_retry_at INTEGER,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS triage_items (
        id TEXT PRIMARY KEY,
        note_id INTEGER NOT NULL,
        staged_path TEXT NOT NULL,
        summary TEXT NOT NULL,
        suggested_new_folder_slug TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(TRIAGE_STATUSES)})),
        resolved_action TEXT,
        resolved_project_id TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        FOREIGN KEY (note_id) REFERENCES note_sync_state(note_id)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_triage_pending_note
        ON triage_items(note_id) WHERE status = 'pending';

      CREATE TABLE IF NOT EXISTS download_suggestions (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        file_sha256 TEXT,
        file_size INTEGER NOT NULL,
        file_mtime_ms INTEGER NOT NULL,
        where_from TEXT,
        suggested_project_id TEXT,
        suggested_dest_dir TEXT,
        suggested_filename TEXT,
        resolved_path TEXT,
        confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
        reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        next_retry_at INTEGER,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(DOWNLOAD_STATUSES)})),
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        UNIQUE(file_path, file_size, file_mtime_ms)
      );

      CREATE INDEX IF NOT EXISTS idx_downloads_sha_status
        ON download_suggestions(file_sha256, status);

      CREATE TABLE IF NOT EXISTS dictation_history (
        id TEXT PRIMARY KEY,
        mode_id TEXT NOT NULL,
        stt_model TEXT NOT NULL,
        post_provider TEXT,
        active_app_bundle_id TEXT,
        configured_output TEXT NOT NULL,
        delivered_output TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        processed_text TEXT NOT NULL,
        word_count INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        partial INTEGER NOT NULL DEFAULT 0 CHECK(partial IN (0, 1)),
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deferred_talkbacks (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        spoken_text TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS provider_health (
        provider_id TEXT PRIMARY KEY CHECK(provider_id IN (${sqlInList(PROVIDER_IDS)})),
        cooldown_until INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error_kind TEXT CHECK(last_error_kind IS NULL OR last_error_kind IN ('quota','transient','unavailable','invalid_output')),
        last_error_message TEXT,
        last_success_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE note_sync_state ADD COLUMN applied_rev INTEGER;

      CREATE TABLE IF NOT EXISTS thread_categories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_categories_name
        ON thread_categories(project_id, name);

      CREATE TABLE IF NOT EXISTS thread_category_assignments (
        thread_id TEXT PRIMARY KEY,
        category_id TEXT NOT NULL REFERENCES thread_categories(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_scan_files (
        file_key TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_history (
        file_key TEXT NOT NULL REFERENCES usage_scan_files(file_key) ON DELETE CASCADE,
        day TEXT NOT NULL,
        provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex')),
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        PRIMARY KEY (file_key, day, provider, model)
      );
    `,
  },
  {
    version: 3,
    sql: "ALTER TABLE note_sync_state ADD COLUMN attempted_rev INTEGER;",
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS provider_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurred_at INTEGER NOT NULL,
        task TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(PROVIDER_RUN_STATUSES)})),
        error_kind TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_provider_runs_occurred_at ON provider_runs(occurred_at);
    `,
  },
  {
    // Claude Code copies earlier messages into resumed and forked sessions; each message counts once.
    version: 5,
    sql: `
      CREATE TABLE IF NOT EXISTS usage_claude_messages (
        dedupe_key TEXT PRIMARY KEY,
        file_key TEXT NOT NULL REFERENCES usage_scan_files(file_key) ON DELETE CASCADE,
        day TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_usage_claude_messages_file ON usage_claude_messages(file_key);

      DELETE FROM usage_history;
      DELETE FROM usage_scan_files;
    `,
  },
  {
    // The app feature a model call ran for (older rows stay NULL and read as "other"), and Claude's cache traffic.
    version: 6,
    sql: `
      ALTER TABLE provider_runs ADD COLUMN feature TEXT;
      ALTER TABLE provider_runs ADD COLUMN cache_read_tokens INTEGER;
      ALTER TABLE provider_runs ADD COLUMN cache_write_tokens INTEGER;
    `,
  },
  {
    version: 7,
    sql: `
      ALTER TABLE note_sync_state ADD COLUMN routed_root TEXT;
      ALTER TABLE triage_items ADD COLUMN kind TEXT NOT NULL DEFAULT 'choose_project'
        CHECK(kind IN ('choose_project', 'review_new_project'));
      ALTER TABLE triage_items ADD COLUMN confidence REAL NOT NULL DEFAULT 0 CHECK(confidence BETWEEN 0 AND 1);
      ALTER TABLE triage_items ADD COLUMN filed_project_id TEXT;
      ALTER TABLE triage_items ADD COLUMN ownership_json TEXT;
    `,
  },
  {
    // SQLite cannot alter a CHECK constraint, so provider_health is rebuilt to accept new error kinds.
    version: 8,
    sql: `
      CREATE TABLE provider_health_next (
        provider_id TEXT PRIMARY KEY CHECK(provider_id IN (${sqlInList(PROVIDER_IDS)})),
        cooldown_until INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error_kind TEXT CHECK(last_error_kind IS NULL OR last_error_kind IN (${sqlInList(PROVIDER_ERROR_KINDS)})),
        last_error_message TEXT,
        last_success_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO provider_health_next SELECT provider_id, cooldown_until, consecutive_failures, last_error_kind,
        last_error_message, last_success_at, updated_at FROM provider_health;
      DROP TABLE provider_health;
      ALTER TABLE provider_health_next RENAME TO provider_health;
    `,
  },
  {
    // One project registry: frozen root -> id, Wishes membership, T3 binding, nesting override, file map, and former (id, root) pairs.
    version: 9,
    sql: `
      CREATE TABLE IF NOT EXISTS project_registry (
        id TEXT PRIMARY KEY,
        root TEXT NOT NULL,
        root_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('route', 't3', 'manual')),
        wishes INTEGER NOT NULL DEFAULT 0,
        t3_project_id TEXT,
        t3_status TEXT NOT NULL DEFAULT 'missing' CHECK(t3_status IN ('verified', 'ambiguous', 'missing')),
        parent_override TEXT,
        file_map_json TEXT,
        map_generated_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_alias (
        id TEXT NOT NULL,
        root TEXT NOT NULL,
        root_key TEXT NOT NULL,
        project_id TEXT NOT NULL,
        PRIMARY KEY (id, root_key)
      );
    `,
  },
  {
    // Per-file write allowances for tracked referenced list files outside .personal-assistant/.
    version: 10,
    sql: `
      CREATE TABLE IF NOT EXISTS file_write_allowances (
        project_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, rel_path)
      );
    `,
  },
  {
    // Rebuildable activity log index, per-item ownership index, tombstones, and log file cursors.
    version: 11,
    sql: `
      CREATE TABLE IF NOT EXISTS activity_events (
        project_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('stored', 'applied', 'skipped', 'undone')),
        stored_event_id TEXT,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        item_id TEXT,
        item_kind TEXT,
        file_rel TEXT,
        text TEXT,
        reason TEXT,
        payload_json TEXT NOT NULL,
        migrated INTEGER NOT NULL DEFAULT 0 CHECK(migrated IN (0, 1)),
        PRIMARY KEY (project_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_activity_events_source
        ON activity_events(project_id, source_kind, source_id);
      CREATE INDEX IF NOT EXISTS idx_activity_events_item
        ON activity_events(project_id, item_id);
      CREATE INDEX IF NOT EXISTS idx_activity_events_stored
        ON activity_events(project_id, stored_event_id);

      CREATE TABLE IF NOT EXISTS item_index (
        project_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_rel TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT,
        source_kind TEXT,
        source_id TEXT,
        owner_event_id TEXT,
        last_status_ts TEXT,
        deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1)),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_item_index_file
        ON item_index(project_id, file_rel);
      CREATE INDEX IF NOT EXISTS idx_item_index_source
        ON item_index(project_id, source_kind, source_id);

      CREATE TABLE IF NOT EXISTS item_tombstones (
        project_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        item_kind TEXT NOT NULL,
        normalized_quote TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, item_id, source_kind, source_id)
      );

      CREATE TABLE IF NOT EXISTS project_log_cursor (
        project_id TEXT NOT NULL,
        log_file TEXT NOT NULL,
        byte_offset INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        PRIMARY KEY (project_id, log_file)
      );
    `,
  },
  {
    // Acknowledged inbox entry IDs per project for thread extraction and backlog import.
    version: 12,
    sql: `
      CREATE TABLE IF NOT EXISTS inbox_ack (
        project_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        acked_at INTEGER NOT NULL,
        trimmed_at INTEGER,
        pre_trim_count INTEGER,
        PRIMARY KEY (project_id, entry_id)
      );
    `,
  },
  {
    // AI-generated parent project suggestions for newly added projects.
    version: 13,
    sql: `
      CREATE TABLE IF NOT EXISTS project_parent_suggestions (
        project_id TEXT PRIMARY KEY,
        suggested_parent_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'dismissed')),
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
    `,
  },
  {
    // Provenance of how a meeting's filed project/directory was chosen ('ai' vs explicit 'user' choice).
    version: 14,
    sql: `ALTER TABLE note_sync_state ADD COLUMN route_source TEXT CHECK(route_source IS NULL OR route_source IN (${sqlInList(ROUTE_SOURCES)}));`,
  },
  {
    // Activity feed sort key and partial indexes for cursor pagination, multi-project filtering, and fast undo lookups (THR-13).
    version: 15,
    sql: `
      ALTER TABLE activity_events ADD COLUMN occurred_at TEXT;
      UPDATE activity_events
        SET occurred_at = COALESCE(NULLIF(json_extract(payload_json, '$.source.occurredAt'), ''), ts)
        WHERE occurred_at IS NULL OR occurred_at = '';
      CREATE INDEX IF NOT EXISTS idx_activity_events_feed
        ON activity_events(occurred_at DESC, ts DESC, event_id DESC, project_id DESC)
        WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread');
      CREATE INDEX IF NOT EXISTS idx_activity_events_project_feed
        ON activity_events(project_id, occurred_at DESC, ts DESC, event_id DESC)
        WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread');
      CREATE INDEX IF NOT EXISTS idx_activity_events_item_type_ts
        ON activity_events(project_id, item_id, type, ts DESC);
    `,
  },
  {
    version: 16,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_activity_work_feed
        ON activity_events(occurred_at DESC, ts DESC, event_id DESC, project_id DESC)
        WHERE migrated = 0 AND ((type = 'stored' AND source_kind IN ('meeting', 'thread'))
          OR (source_kind = 'app' AND type IN ('applied', 'undone')));
      CREATE INDEX IF NOT EXISTS idx_activity_related_wishes
        ON activity_events(project_id, ts DESC)
        WHERE json_type(payload_json, '$.relatedWishIds') = 'array';
    `,
  },
];
