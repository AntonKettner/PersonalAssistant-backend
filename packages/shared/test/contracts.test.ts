import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  DOWNLOAD_STATUSES,
  MIGRATIONS,
  NOTE_SYNC_STATUSES,
  PROVIDER_ERROR_KINDS,
  TRIAGE_STATUSES,
  validateConfig,
  validateRoutes,
} from "../src";

const repoRoot = resolve(import.meta.dir, "../../..");

describe("packages/shared contracts", () => {
  test("bare { version: 1 } config boots cleanly with complete defaults", () => {
    const cfg = validateConfig({ version: 1 });
    expect(cfg.app.open_at_login).toBe(true);
    expect(cfg.app.show_in_dock).toBe(false);
    expect(cfg.dictation.default_mode_id).toBe("verbatim");
    expect(cfg.dictation.model).toBe("stt-rt-v6");
    expect(cfg.providers.roles.default).toEqual(["google", "anthropic", "codex"]);
    expect(cfg.providers.roles.untrusted_content).toEqual(["anthropic"]);
    expect(cfg.providers.definitions.anthropic.model).toBe("claude-opus-5-5");
    expect(cfg.openwhispr.enabled).toBe(false);
    expect(cfg.downloads.enabled).toBe(false);
  });

  test("example config.yaml and routes.yaml parse and validate cleanly", () => {
    const rawConfig = parseYaml(readFileSync(resolve(repoRoot, "config/config.example.yaml"), "utf8"));
    const cfg = validateConfig(rawConfig);
    expect(cfg.dictation.modes.length).toBeGreaterThanOrEqual(4);
    expect(cfg.voice.hotkey).toBe("CommandOrControl+Shift+A");

    const rawRoutes = parseYaml(readFileSync(resolve(repoRoot, "config/routes.example.yaml"), "utf8"));
    const routes = validateRoutes(rawRoutes);
    expect(routes.routes.map((r) => r.id)).toEqual(["personal", "example-research", "example-app"]);
  });

  test("minimal route { id, root_path } populates default directory layout", () => {
    const routes = validateRoutes({
      version: 1,
      routes: [{ id: "minimal", root_path: "~/Privat/minimal" }],
    });
    expect(routes.routes[0]?.raw_transcripts_dir).toBe(".meetings/raw");
    expect(routes.routes[0]?.todos_path).toBe(".todos/README.md");
    expect(routes.routes[0]?.default_download_dir).toBe("docs");
  });

  test("rejects non-tool-free providers in untrusted_content role", () => {
    expect(() =>
      validateConfig({
        version: 1,
        providers: {
          roles: {
            default: ["google", "anthropic"],
            untrusted_content: ["google", "anthropic"],
          },
        },
      }),
    ).toThrow(/untrusted_content/);
  });

  test("SQLite migrations apply cleanly and enforce resting-state CHECK constraints", () => {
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

    for (const status of TRIAGE_STATUSES) {
      expect(() =>
        db
          .query(
            `INSERT INTO triage_items (id, note_id, staged_path, summary, suggested_new_folder_slug, candidates_json, reason, status, created_at)
             VALUES (?, 2, '/tmp/staged.md', 'sum', 'slug', '[]', 'reason', ?, 100)`,
          )
          .run(`t-${status}`, status),
      ).not.toThrow();
    }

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
    db.close();
  });
});
