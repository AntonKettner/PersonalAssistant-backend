import { type Database } from "bun:sqlite";
import {
  normalizeQuote,
  readProjectLog,
  sourceIdOf,
  StoredEventSchema,
  type ActivityEvent,
  type StoredEvent,
} from "./activityLog";

export type IndexedItem = {
  projectId: string;
  itemId: string;
  kind: string;
  fileRel: string;
  text: string;
  status: string | null;
  sourceKind: string | null;
  sourceId: string | null;
  ownerEventId: string | null;
  lastStatusTs: string | null;
  deleted: boolean;
};

type ItemIndexRow = {
  project_id: string;
  item_id: string;
  kind: string;
  file_rel: string;
  text: string;
  status: string | null;
  source_kind: string | null;
  source_id: string | null;
  owner_event_id: string | null;
  last_status_ts: string | null;
  deleted: number;
};

const mapItemRow = (row: ItemIndexRow): IndexedItem => ({
  projectId: row.project_id,
  itemId: row.item_id,
  kind: row.kind,
  fileRel: row.file_rel,
  text: row.text,
  status: row.status,
  sourceKind: row.source_kind,
  sourceId: row.source_id,
  ownerEventId: row.owner_event_id,
  lastStatusTs: row.last_status_ts,
  deleted: row.deleted === 1,
});

function applyEventToIndex(db: Database, projectId: string, event: ActivityEvent, nowMs: number, preserveTrimmed = false): void {
  const sourceKind = event.source.kind;
  const sourceId = sourceIdOf(event.source);
  const migrated = "migrated" in event && event.migrated ? 1 : 0;
  const storedEventId =
    "storedEventId" in event
      ? (event.storedEventId ?? null)
      : "targetEventId" in event
        ? (event.targetEventId ?? null)
        : null;
  const itemId = "itemId" in event ? (event.itemId ?? null) : null;
  const itemKind = "kind" in event && typeof event.kind === "string"
    ? event.kind
    : "itemKind" in event
      ? (event.itemKind ?? null)
      : null;
  const fileRel = "file" in event ? (event.file ?? null) : null;
  const text = "text" in event ? (event.text ?? null) : null;
  const reason = "reason" in event ? (event.reason ?? null) : null;

  db.run(
    `INSERT OR IGNORE INTO activity_events
      (project_id, event_id, ts, type, stored_event_id, source_kind, source_id, item_id, item_kind, file_rel, text, reason, payload_json, migrated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      projectId,
      event.eventId,
      event.ts,
      event.type,
      storedEventId,
      sourceKind,
      sourceId,
      itemId,
      itemKind,
      fileRel,
      text,
      reason,
      JSON.stringify(event),
      migrated,
    ],
  );

  if (event.type === "stored") {
    if (event.source.kind === "thread" && event.source.inboxEntryId) {
      if (preserveTrimmed) {
        db.run(
          `INSERT OR IGNORE INTO inbox_ack (project_id, entry_id, acked_at, trimmed_at) VALUES (?, ?, ?, NULL)`,
          [projectId, event.source.inboxEntryId, nowMs],
        );
      } else {
        // Live/incremental stored events reset trimmed_at = NULL so a repeated byte-identical entry is protected before ackInboxEntries.
        db.run(
          `INSERT INTO inbox_ack (project_id, entry_id, acked_at, trimmed_at) VALUES (?, ?, ?, NULL)
           ON CONFLICT(project_id, entry_id) DO UPDATE SET acked_at = excluded.acked_at, trimmed_at = NULL`,
          [projectId, event.source.inboxEntryId, nowMs],
        );
      }
    }
    for (const item of event.items) {
      if (item.kind === "todo.add") {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'todo', ?, ?, 'open', ?, ?, ?, ?, 0, ?)
           ON CONFLICT(project_id, item_id) DO UPDATE SET
             file_rel = excluded.file_rel,
             text = excluded.text,
             source_kind = excluded.source_kind,
             source_id = excluded.source_id,
             owner_event_id = excluded.owner_event_id,
             deleted = 0,
             updated_at = excluded.updated_at`,
          [projectId, item.id, item.file, item.text, sourceKind, sourceId, event.eventId, event.source.occurredAt, nowMs],
        );
      } else if (item.kind === "wish.add") {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'wish', ?, ?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(project_id, item_id) DO UPDATE SET
             file_rel = excluded.file_rel,
             text = excluded.text,
             status = excluded.status,
             source_kind = excluded.source_kind,
             source_id = excluded.source_id,
             owner_event_id = excluded.owner_event_id,
             deleted = 0,
             updated_at = excluded.updated_at`,
          [projectId, item.id, item.file, item.text, item.status ?? "open", sourceKind, sourceId, event.eventId, event.source.occurredAt, nowMs],
        );
      } else if (item.kind === "progress.add") {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'progress', ?, ?, NULL, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(project_id, item_id) DO UPDATE SET
             file_rel = excluded.file_rel,
             text = excluded.text,
             source_kind = excluded.source_kind,
             source_id = excluded.source_id,
             owner_event_id = excluded.owner_event_id,
             deleted = 0,
             updated_at = excluded.updated_at`,
          [projectId, item.id, item.file, `${item.date} — ${item.event}`, sourceKind, sourceId, event.eventId, event.source.occurredAt, nowMs],
        );
      }
    }
    return;
  }

  if (event.type === "applied") {
    if (event.kind === "todo.done") {
      const existing = getIndexedItem(db, projectId, event.itemId);
      if (existing) {
        db.run(
          `UPDATE item_index SET status = 'done', last_status_ts = ?, updated_at = ? WHERE project_id = ? AND item_id = ?`,
          [event.source.occurredAt, nowMs, projectId, event.itemId],
        );
      } else {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'todo', ?, ?, 'done', ?, ?, ?, ?, 0, ?)`,
          [projectId, event.itemId, event.file, event.text ?? "", sourceKind, sourceId, event.eventId, event.source.occurredAt, nowMs],
        );
      }
    } else if (event.kind === "todo.set") {
      const existing = getIndexedItem(db, projectId, event.itemId);
      if (existing) {
        // An app edit turns a meeting/thread-owned item into a human-edited survivor so reroute/resync never deletes it.
        const nextSourceKind = sourceKind === "app" ? "app" : existing.sourceKind;
        const nextSourceId = sourceKind === "app" ? sourceId : existing.sourceId;
        db.run(
          `UPDATE item_index SET text = COALESCE(?, text), status = COALESCE(?, status), source_kind = ?, source_id = ?, last_status_ts = CASE WHEN ? IS NOT NULL THEN ? ELSE last_status_ts END, updated_at = ?
           WHERE project_id = ? AND item_id = ?`,
          [event.text ?? null, event.status ?? null, nextSourceKind, nextSourceId, event.status ?? null, event.source.occurredAt, nowMs, projectId, event.itemId],
        );
      } else if (event.text !== undefined) {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          [projectId, event.itemId, event.file, event.text, event.status ?? "open", sourceKind, sourceId, event.eventId, event.source.occurredAt, nowMs],
        );
      }
    } else if (event.kind === "todo.delete" || event.kind === "wish.delete") {
      db.run(
        `UPDATE item_index SET deleted = 1, updated_at = ? WHERE project_id = ? AND item_id = ?`,
        [nowMs, projectId, event.itemId],
      );
    } else if (event.kind === "wish.status" || event.kind === "wish.set") {
      const existing = getIndexedItem(db, projectId, event.itemId);
      if (existing) {
        const nextSourceKind = sourceKind === "app" ? "app" : (existing.sourceKind ?? sourceKind);
        const nextSourceId = sourceKind === "app" ? sourceId : (existing.sourceId ?? sourceId);
        db.run(
          `UPDATE item_index SET text = COALESCE(?, text), status = COALESCE(?, status), source_kind = ?, source_id = ?, last_status_ts = CASE WHEN ? IS NOT NULL THEN ? ELSE last_status_ts END, updated_at = ?
           WHERE project_id = ? AND item_id = ?`,
          [event.text ?? null, event.status ?? null, nextSourceKind, nextSourceId, event.status ?? null, event.source.occurredAt, nowMs, projectId, event.itemId],
        );
      } else {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'wish', ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          [
            projectId,
            event.itemId,
            event.file,
            event.text ?? "",
            event.status ?? "open",
            sourceKind,
            sourceId,
            event.eventId,
            event.status ? event.source.occurredAt : null,
            nowMs,
          ],
        );
      }
    }
    return;
  }

  if (event.type === "undone") {
    const existing = getIndexedItem(db, projectId, event.itemId);
    db.run(
      `UPDATE item_index SET deleted = 1, updated_at = ? WHERE project_id = ? AND item_id = ?`,
      [nowMs, projectId, event.itemId],
    );
    const tombSourceKind = existing?.sourceKind ?? sourceKind;
    const tombSourceId = existing?.sourceId ?? sourceId;
    const tombKind = event.itemKind ?? existing?.kind ?? "todo";
    db.run(
      `INSERT OR REPLACE INTO item_tombstones (project_id, item_id, source_kind, source_id, item_kind, normalized_quote, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        projectId,
        event.itemId,
        tombSourceKind,
        tombSourceId,
        tombKind,
        event.normalizedQuote ? normalizeQuote(event.normalizedQuote) : null,
        event.ts,
      ],
    );
  }
}

export function indexLogEvents(db: Database, projectId: string, events: readonly ActivityEvent[], nowMs = Date.now()): void {
  if (events.length === 0) return;
  db.transaction(() => {
    for (const event of events) applyEventToIndex(db, projectId, event, nowMs);
  })();
}

// Incrementally syncs any unindexed JSONL activity log events from disk into SQLite (recovers crashes between JSONL append and DB index).
export function syncProjectLogToIndex(
  db: Database,
  projectId: string,
  projectRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
  nowMs = Date.now(),
): { syncedEvents: number } {
  const entries = readProjectLog(projectRoot, allowedRoots, homeDir);
  if (entries.length === 0) return { syncedEvents: 0 };
  let syncedEvents = 0;
  db.transaction(() => {
    const existsStmt = db.query<{ event_id: string }, [string, string]>(
      "SELECT event_id FROM activity_events WHERE project_id = ? AND event_id = ?",
    );
    for (const { event } of entries) {
      if (existsStmt.get(projectId, event.eventId)) continue;
      applyEventToIndex(db, projectId, event, nowMs);
      syncedEvents++;
    }
  })();
  return { syncedEvents };
}

// Rebuilds a project's SQLite index cleanly from its append-only .personal-assistant/log/*.jsonl files.
export function rebuildProjectIndex(
  db: Database,
  projectId: string,
  projectRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
  nowMs = Date.now(),
): { eventCount: number } {
  const entries = readProjectLog(projectRoot, allowedRoots, homeDir);
  db.transaction(() => {
    db.run("DELETE FROM activity_events WHERE project_id = ?", [projectId]);
    db.run("DELETE FROM item_index WHERE project_id = ?", [projectId]);
    db.run("DELETE FROM item_tombstones WHERE project_id = ?", [projectId]);
    db.run("DELETE FROM project_log_cursor WHERE project_id = ?", [projectId]);
    for (const { event } of entries) applyEventToIndex(db, projectId, event, nowMs, true);
  })();
  return { eventCount: entries.length };
}

export function getIndexedItem(db: Database, projectId: string, itemId: string): IndexedItem | null {
  const row = db
    .query<ItemIndexRow, [string, string]>(
      `SELECT project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted
       FROM item_index WHERE project_id = ? AND item_id = ?`,
    )
    .get(projectId, itemId);
  return row ? mapItemRow(row) : null;
}

export function listOwnedItemsForSource(
  db: Database,
  projectId: string,
  sourceKind: string,
  sourceId: string,
  kind?: string,
): IndexedItem[] {
  const rows = kind
    ? db
        .query<ItemIndexRow, [string, string, string, string]>(
          `SELECT project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted
           FROM item_index WHERE project_id = ? AND source_kind = ? AND source_id = ? AND kind = ? AND deleted = 0`,
        )
        .all(projectId, sourceKind, sourceId, kind)
    : db
        .query<ItemIndexRow, [string, string, string]>(
          `SELECT project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted
           FROM item_index WHERE project_id = ? AND source_kind = ? AND source_id = ? AND deleted = 0`,
        )
        .all(projectId, sourceKind, sourceId);
  return rows.map(mapItemRow);
}

export function getProjectKnownIds(db: Database, projectId: string): Set<string> {
  const rows = db
    .query<{ item_id: string }, [string]>("SELECT item_id FROM item_index WHERE project_id = ?")
    .all(projectId);
  return new Set(rows.map((r) => r.item_id));
}

export function isItemTombstoned(
  db: Database,
  projectId: string,
  sourceKind: string,
  sourceId: string,
  itemKind: string,
  itemId: string,
  quote?: string | null,
): boolean {
  const byId = db
    .query<{ item_id: string }, [string, string, string, string]>(
      "SELECT item_id FROM item_tombstones WHERE project_id = ? AND item_id = ? AND source_kind = ? AND source_id = ?",
    )
    .get(projectId, itemId, sourceKind, sourceId);
  if (byId) return true;
  if (quote) {
    const norm = normalizeQuote(quote);
    if (norm) {
      const baseKind = itemKind.split(".")[0] ?? itemKind;
      const byQuote = db
        .query<{ item_id: string }, [string, string, string, string, string, string]>(
          "SELECT item_id FROM item_tombstones WHERE project_id = ? AND source_kind = ? AND source_id = ? AND item_kind IN (?, ?) AND normalized_quote = ?",
        )
        .get(projectId, sourceKind, sourceId, itemKind, baseKind, norm);
      if (byQuote) return true;
    }
  }
  return false;
}

// Returns the latest non-migrated stored event for a given source (used for forced resync replay without a new LLM call).
export function getLatestStoredEventForSource(
  db: Database,
  projectId: string,
  sourceKind: string,
  sourceId: string,
): StoredEvent | null {
  const row = db
    .query<{ payload_json: string }, [string, string, string]>(
      `SELECT payload_json FROM activity_events
       WHERE project_id = ? AND type = 'stored' AND migrated = 0 AND source_kind = ? AND source_id = ?
       ORDER BY ts DESC, rowid DESC LIMIT 1`,
    )
    .get(projectId, sourceKind, sourceId);
  if (!row) return null;
  try {
    const parsed = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Returns the latest status-change timestamp (ms) for an item, ignoring earlier events from the excluded source (§2 re-extract rule).
export function getLastStatusTsExcludingSource(
  db: Database,
  projectId: string,
  itemId: string,
  excludeSourceKind: string,
  excludeSourceId: string,
): number {
  const rows = db
    .query<{ payload_json: string }, [string, string, string, string]>(
      `SELECT payload_json FROM activity_events
       WHERE project_id = ? AND item_id = ? AND type = 'applied'
         AND item_kind IN ('todo.done', 'todo.set', 'wish.status', 'wish.set', 'todo.add', 'wish.add')
         AND NOT (source_kind = ? AND source_id = ?)`,
    )
    .all(projectId, itemId, excludeSourceKind, excludeSourceId);
  let latest = NaN;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload_json) as { source?: { occurredAt?: string }; status?: string };
      const occurredAt = parsed.source?.occurredAt;
      if (!occurredAt) continue;
      const ms = Date.parse(occurredAt);
      if (Number.isFinite(ms) && (!Number.isFinite(latest) || ms > latest)) latest = ms;
    } catch {
      // Skip malformed payloads.
    }
  }
  if (Number.isFinite(latest)) return latest;
  const indexed = getIndexedItem(db, projectId, itemId);
  if (!indexed?.lastStatusTs) return NaN;
  if (indexed.sourceKind === excludeSourceKind && indexed.sourceId === excludeSourceId) return NaN;
  const ms = Date.parse(indexed.lastStatusTs);
  return Number.isFinite(ms) ? ms : NaN;
}

export type PendingStoredEvent = {
  event: StoredEvent;
  pendingItemIds: Set<string>;
  pendingRemoveIds: Set<string>;
};

// Lists unsettled `app` stored events so the sweeper can reconcile provably committed writes from disk without reissuing mutations.
export function listPendingAppStoredEvents(db: Database, projectId: string): PendingStoredEvent[] {
  const storedRows = db
    .query<{ event_id: string; payload_json: string }, [string]>(
      "SELECT event_id, payload_json FROM activity_events WHERE project_id = ? AND type = 'stored' AND migrated = 0 AND source_kind = 'app' ORDER BY ts ASC, rowid ASC",
    )
    .all(projectId);
  const out: PendingStoredEvent[] = [];
  for (const row of storedRows) {
    let parsed: StoredEvent | undefined;
    try {
      const res = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
      if (res.success) parsed = res.data;
    } catch {
      continue;
    }
    if (!parsed) continue;
    const settledRows = db
      .query<{ item_id: string | null }, [string, string]>(
        "SELECT item_id FROM activity_events WHERE project_id = ? AND stored_event_id = ? AND type IN ('applied', 'skipped', 'undone')",
      )
      .all(projectId, row.event_id);
    const settledItems = new Set(settledRows.flatMap((r) => (r.item_id ? [r.item_id] : [])));
    const pendingItemIds = new Set(parsed.items.map((i) => i.id).filter((id) => !settledItems.has(id)));
    if (pendingItemIds.size > 0) {
      out.push({ event: parsed, pendingItemIds, pendingRemoveIds: new Set() });
    }
  }
  return out;
}

// Lists stored pipeline events that still have items or removals not yet settled by an applied, skipped, or undone event.
export function listPendingStoredEvents(db: Database, projectId: string): PendingStoredEvent[] {
  const storedRows = db
    .query<{ event_id: string; payload_json: string }, [string]>(
      "SELECT event_id, payload_json FROM activity_events WHERE project_id = ? AND type = 'stored' AND migrated = 0 AND source_kind != 'app' ORDER BY ts ASC, rowid ASC",
    )
    .all(projectId);
  const out: PendingStoredEvent[] = [];
  for (const row of storedRows) {
    let parsed: StoredEvent | undefined;
    try {
      const res = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
      if (res.success) parsed = res.data;
    } catch {
      continue;
    }
    if (!parsed) continue;
    const settledRows = db
      .query<{ item_id: string | null; type: string }, [string, string]>(
        "SELECT item_id, type FROM activity_events WHERE project_id = ? AND stored_event_id = ? AND type IN ('applied', 'skipped', 'undone')",
      )
      .all(projectId, row.event_id);
    const settledItems = new Set(settledRows.flatMap((r) => (r.item_id ? [r.item_id] : [])));
    const pendingItemIds = new Set(parsed.items.map((i) => i.id).filter((id) => !settledItems.has(id)));
    const pendingRemoveIds = new Set((parsed.removeIds ?? []).filter((id) => !settledItems.has(id)));
    if (pendingItemIds.size > 0 || pendingRemoveIds.size > 0) {
      out.push({ event: parsed, pendingItemIds, pendingRemoveIds });
    }
  }
  return out;
}
