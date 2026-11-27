import { Database } from "bun:sqlite";
import { closeSync, constants, fchmodSync, openSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, STATE_DB_OPEN_PRAGMAS, type SseEvent } from "@pa/shared";

export type Notify = (event: SseEvent) => void;

export function openState(stateDir: string): Database {
  const path = join(stateDir, "state.db");
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }

  const db = new Database(path, { strict: true });
  try {
    for (const pragma of STATE_DB_OPEN_PRAGMAS) db.exec(pragma);
    db.transaction(() => {
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
      for (const migration of MIGRATIONS) {
        if (migration.version <= version) continue;
        db.exec(migration.sql);
        db.run("INSERT INTO schema_migrations VALUES (?, ?)", [migration.version, new Date().toISOString()]);
        db.exec(`PRAGMA user_version = ${migration.version}`);
      }
    })();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function getKv(db: Database, key: string): string | null {
  return db.query<{ value: string }, [string]>("SELECT value FROM kv_state WHERE key = ?").get(key)?.value ?? null;
}

export function setKv(db: Database, key: string, value: string, now = Date.now()): void {
  db.run(`INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [key, value, now]);
}

export function notifyInbox(db: Database, notify?: Notify): void {
  const pendingCount = db.query<{ count: number }, []>(`SELECT
    (SELECT COUNT(*) FROM triage_items WHERE status = 'pending') +
    (SELECT COUNT(*) FROM note_sync_state WHERE status = 'failed') AS count`).get()?.count ?? 0;
  notify?.({ type: "inbox.updated", pendingCount });
}
