import { type Database } from "bun:sqlite";
import { type ItemOrigin } from "@pa/shared";
import {
  ActivityEventSchema,
  AppliedEventSchema,
  normalizeQuote,
  readProjectLogIncremental,
  sourceIdOf,
  StoredEventSchema,
  type ActivityEvent,
  type LogFileCursor,
  type StoredEvent,
  type SourceRef,
  wishHeadlineWithSource,
} from "./activityLog";
import { parseWishes } from "../automations/wishesMarkdown";
import { sanitizeWishIds } from "./markers";
import { sameRun } from "./sheetFile";

export const TIMELINE_CLEAR_SENTINEL = "__timeline_clear__";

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

const normalizeWishStatus = (status: string | null | undefined): string | null =>
  status === "reopened" ? "open" : (status ?? null);

function applyEventToIndex(db: Database, projectId: string, event: ActivityEvent, nowMs: number, preserveTrimmed = false): void {
  const sourceKind = event.source.kind;
  const sourceId = sourceIdOf(event.source);
  const occurredAt = event.source.occurredAt || event.ts;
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
      (project_id, event_id, ts, occurred_at, type, stored_event_id, source_kind, source_id, item_id, item_kind, file_rel, text, reason, payload_json, migrated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      projectId,
      event.eventId,
      event.ts,
      occurredAt,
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
        const todoStatus = item.status ?? "open";
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(project_id, item_id) DO UPDATE SET
             file_rel = excluded.file_rel,
             text = excluded.text,
             status = excluded.status,
             source_kind = excluded.source_kind,
             source_id = excluded.source_id,
             owner_event_id = excluded.owner_event_id,
             deleted = 0,
             updated_at = excluded.updated_at`,
          [projectId, item.id, item.file, item.text, todoStatus, sourceKind, sourceId, event.eventId, occurredAt, nowMs],
        );
      } else if (item.kind === "wish.add") {
        const wishStatus = normalizeWishStatus(item.status) ?? "open";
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
          [projectId, item.id, item.file, item.text, wishStatus, sourceKind, sourceId, event.eventId, occurredAt, nowMs],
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
          [projectId, item.id, item.file, `${item.date} — ${item.event}`, sourceKind, sourceId, event.eventId, occurredAt, nowMs],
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
          [occurredAt, nowMs, projectId, event.itemId],
        );
      } else {
        // Completing an adopted human-authored item must NEVER assign ownership to the completing meeting/thread.
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'todo', ?, ?, 'done', 'file', 'adopted', ?, ?, 0, ?)`,
          [projectId, event.itemId, event.file, event.text ?? "", event.eventId, occurredAt, nowMs],
        );
      }
    } else if (event.kind === "todo.set") {
      const existing = getIndexedItem(db, projectId, event.itemId);
      if (existing) {
        // An app edit turns a meeting/thread-owned item into a human-edited survivor so reroute/resync never deletes it.
        const nextSourceKind = sourceKind === "app" ? "app" : existing.sourceKind;
        const nextSourceId = sourceKind === "app" ? sourceId : existing.sourceId;
        const statusChanged = event.status !== undefined && event.status !== existing.status;
        db.run(
          `UPDATE item_index SET text = COALESCE(?, text), status = COALESCE(?, status), source_kind = ?, source_id = ?, last_status_ts = CASE WHEN ? = 1 THEN ? ELSE last_status_ts END, updated_at = ?
           WHERE project_id = ? AND item_id = ?`,
          [event.text ?? null, event.status ?? null, nextSourceKind, nextSourceId, statusChanged ? 1 : 0, occurredAt, nowMs, projectId, event.itemId],
        );
      } else if (event.text !== undefined) {
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          [projectId, event.itemId, event.file, event.text, event.status ?? null, sourceKind, sourceId, event.eventId, event.status ? occurredAt : null, nowMs],
        );
      }
    } else if (event.kind === "todo.restore" || event.kind === "wish.restore") {
      // Undo of a delete revives the item as it was: its original owner stays and its tombstone goes.
      db.run(`UPDATE item_index SET deleted = 0, updated_at = ? WHERE project_id = ? AND item_id = ?`, [nowMs, projectId, event.itemId]);
      db.run(`DELETE FROM item_tombstones WHERE project_id = ? AND item_id = ?`, [projectId, event.itemId]);
    } else if (event.kind === "todo.delete" || event.kind === "wish.delete") {
      const existing = getIndexedItem(db, projectId, event.itemId);
      db.run(
        `UPDATE item_index SET deleted = 1, updated_at = ? WHERE project_id = ? AND item_id = ?`,
        [nowMs, projectId, event.itemId],
      );
      // Human app deletions tombstone both ID and original normalized source quote (even if the item was previously app-edited).
      if (sourceKind === "app") {
        const origin = findOriginalCreatorForItem(db, projectId, event.itemId);
        const tombSourceKind = origin?.sourceKind ?? (existing?.sourceKind && existing.sourceKind !== "app" && existing.sourceKind !== "file" ? existing.sourceKind : null);
        const tombSourceId = origin?.sourceId ?? (tombSourceKind ? existing?.sourceId ?? null : null);
        const tombKind = origin?.itemKind ?? existing?.kind ?? (event.kind === "todo.delete" ? "todo" : "wish");
        if (tombSourceKind && tombSourceId) {
          db.run(
            `INSERT OR REPLACE INTO item_tombstones (project_id, item_id, source_kind, source_id, item_kind, normalized_quote, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              projectId,
              event.itemId,
              tombSourceKind,
              tombSourceId,
              tombKind,
              origin?.quote ? normalizeQuote(origin.quote) : null,
              event.ts,
            ],
          );
        }
      }
    } else if (event.kind === "wish.status" || event.kind === "wish.set" || (event.kind === "wish.add" && sourceKind === "app")) {
      const existing = getIndexedItem(db, projectId, event.itemId);
      if (existing && event.kind === "wish.add") return;
      const nextWishStatus = normalizeWishStatus(event.status);
      if (existing) {
        const nextSourceKind = sourceKind === "app" ? "app" : (existing.sourceKind ?? sourceKind);
        const nextSourceId = sourceKind === "app" ? sourceId : (existing.sourceId ?? sourceId);
        db.run(
          `UPDATE item_index SET text = COALESCE(?, text), status = COALESCE(?, status), source_kind = ?, source_id = ?, last_status_ts = CASE WHEN ? IS NOT NULL THEN ? ELSE last_status_ts END, updated_at = ?
           WHERE project_id = ? AND item_id = ?`,
          [event.text ?? null, nextWishStatus, nextSourceKind, nextSourceId, nextWishStatus, occurredAt, nowMs, projectId, event.itemId],
        );
      } else {
        // Updating an adopted human-authored wish must NEVER assign ownership to the updating meeting/thread.
        const initialSourceKind = event.kind === "wish.status" && sourceKind !== "app" ? "file" : sourceKind;
        const initialSourceId = event.kind === "wish.status" && sourceKind !== "app" ? "adopted" : sourceId;
        db.run(
          `INSERT INTO item_index (project_id, item_id, kind, file_rel, text, status, source_kind, source_id, owner_event_id, last_status_ts, deleted, updated_at)
           VALUES (?, ?, 'wish', ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          [
            projectId,
            event.itemId,
            event.file,
            event.text ?? "",
            nextWishStatus ?? "open",
            initialSourceKind,
            initialSourceId,
            event.eventId,
            nextWishStatus ? occurredAt : null,
            nowMs,
          ],
        );
      }
    }
    return;
  }

  if (event.type === "undone") {
    const existing = getIndexedItem(db, projectId, event.itemId);
    const kind = event.itemKind;
    const isCreationUndo =
      !kind ||
      kind === "todo" ||
      kind === "wish" ||
      kind === "progress" ||
      kind === "todo.add" ||
      kind === "wish.add" ||
      kind === "progress.add";
    if (isCreationUndo) {
      db.run(
        `UPDATE item_index SET deleted = 1, updated_at = ? WHERE project_id = ? AND item_id = ?`,
        [nowMs, projectId, event.itemId],
      );
    } else if (kind === "todo.done" || (kind === "wish.status" && event.restoredStatus)) {
      const prevStatusTs = latestActiveStatusTs(db, projectId, event.itemId);
      const restored = normalizeWishStatus(event.restoredStatus) ?? "open";
      db.run(
        `UPDATE item_index SET status = ?, last_status_ts = ?, updated_at = ? WHERE project_id = ? AND item_id = ?`,
        [restored, prevStatusTs, nowMs, projectId, event.itemId],
      );
    }
    const useEventSource = sourceKind !== "app" && sourceKind !== "file";
    const tombSourceKind = useEventSource ? sourceKind : (existing?.sourceKind ?? sourceKind);
    const tombSourceId = useEventSource ? sourceId : (existing?.sourceId ?? sourceId);
    const tombKind = kind ?? existing?.kind ?? "todo";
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

// Incrementally syncs any unindexed JSONL activity log events from disk into SQLite using per-file byte/mtime cursors.
export function syncProjectLogToIndex(
  db: Database,
  projectId: string,
  projectRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
  nowMs = Date.now(),
): { syncedEvents: number } {
  const cursorRows = db
    .query<{ log_file: string; byte_offset: number; mtime_ms: number }, [string]>(
      "SELECT log_file, byte_offset, mtime_ms FROM project_log_cursor WHERE project_id = ?",
    )
    .all(projectId);
  const cursors = new Map<string, LogFileCursor>(
    cursorRows.map((row) => [row.log_file, { byteOffset: row.byte_offset, mtimeMs: row.mtime_ms }]),
  );
  const { events: entries, cursors: updatedCursors } = readProjectLogIncremental(projectRoot, allowedRoots, cursors, homeDir);
  if (entries.length === 0 && updatedCursors.length === 0) return { syncedEvents: 0 };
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
    const upsertCursor = db.query<void, [string, string, number, number]>(
      `INSERT INTO project_log_cursor (project_id, log_file, byte_offset, mtime_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, log_file) DO UPDATE SET
         byte_offset = excluded.byte_offset,
         mtime_ms = excluded.mtime_ms`,
    );
    for (const cursor of updatedCursors) {
      upsertCursor.run(projectId, cursor.file, cursor.byteOffset, cursor.mtimeMs);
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
  const { events: entries, cursors } = readProjectLogIncremental(projectRoot, allowedRoots, new Map(), homeDir);
  db.transaction(() => {
    db.run("DELETE FROM activity_events WHERE project_id = ?", [projectId]);
    db.run("DELETE FROM item_index WHERE project_id = ?", [projectId]);
    db.run("DELETE FROM item_tombstones WHERE project_id = ?", [projectId]);
    db.run("DELETE FROM project_log_cursor WHERE project_id = ?", [projectId]);
    for (const { event } of entries) applyEventToIndex(db, projectId, event, nowMs, true);
    const insertCursor = db.query<void, [string, string, number, number]>(
      `INSERT INTO project_log_cursor (project_id, log_file, byte_offset, mtime_ms) VALUES (?, ?, ?, ?)`,
    );
    for (const cursor of cursors) {
      insertCursor.run(projectId, cursor.file, cursor.byteOffset, cursor.mtimeMs);
    }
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

export type DerivedFrom = { kind: "meeting" | "thread"; title: string | null };
type Creator = DerivedFrom & { noteId: number | null; threadId: string | null; link: string | null };
type WrittenTodo = { kind: "todo"; text: string; wishIds: readonly string[]; coverage: string; from: DerivedFrom };
type WrittenWish = { kind: "wish"; headlines: readonly string[]; from: DerivedFrom };
export type DerivedItem = (WrittenTodo | WrittenWish) & { origin: ItemOrigin };
export type DerivedItems = ReadonlyMap<string, DerivedItem>;
export type DerivedTodoCheck = { text: string; note: string | null; wishIds: readonly string[]; coverage: string };
type WrittenRecord = Omit<WrittenTodo, "from"> | Omit<WrittenWish, "from">;
type Written = { creator: Creator; items: ReadonlyMap<string, WrittenRecord> };

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

// The headlines the parser reads back from the line the writer adds now, or added with a source link before.
function writtenHeadlines(text: string, source: SourceRef): string[] {
  const bodies = new Set([oneLine(text), wishHeadlineWithSource(oneLine(text), source)]);
  return [...bodies].flatMap((body) => parseWishes(`- ⬜ ${body} <!-- pa id=headline -->\n`).sections.flatMap((section) => section.wishes).slice(0, 1).map((wish) => wish.textMd));
}

// Stored events never change, so each one is parsed once per database.
const writtenByDb = new WeakMap<Database, Map<string, Written | null>>();

function writtenItems(db: Database, eventKey: string, payloadJson: string): Written | null {
  let cache = writtenByDb.get(db);
  if (!cache) writtenByDb.set(db, (cache = new Map()));
  const cached = cache.get(eventKey);
  if (cached !== undefined) return cached;
  let written: Written | null = null;
  try {
    const parsed = StoredEventSchema.safeParse(JSON.parse(payloadJson));
    const source = parsed.success ? parsed.data.source : null;
    if (parsed.success && (source?.kind === "meeting" || source?.kind === "thread")) {
      const items = new Map<string, WrittenRecord>();
      for (const item of parsed.data.items) {
        if (item.kind === "todo.add") {
          items.set(item.id, { kind: "todo", text: item.text, wishIds: sanitizeWishIds(item.wishIds), coverage: item.wishCoverage ?? "full" });
        } else if (item.kind === "wish.add") {
          items.set(item.id, { kind: "wish", headlines: writtenHeadlines(item.text, source) });
        }
      }
      const thread = source.kind === "thread" ? source : null;
      written = { creator: { kind: source.kind, title: source.title ?? null, noteId: source.kind === "meeting" ? source.noteId : null, threadId: thread?.threadId ?? null, link: thread?.link ?? null }, items };
    }
  } catch {
    // A malformed payload marks nothing.
  }
  if (cache.size >= 5000) cache.clear();
  cache.set(eventKey, written);
  return written;
}

// Live to-dos and wishes a meeting or thread extraction created, with the wording and links PA wrote and the creator's current title.
export function listDerivedItems(db: Database, projectId: string): DerivedItems {
  const rows = db
    .query<{ item_id: string; event_id: string; payload_json: string }, [string]>(
      `SELECT i.item_id, e.event_id, e.payload_json FROM item_index i
       JOIN activity_events e ON e.project_id = i.project_id AND e.event_id = i.owner_event_id
       WHERE i.project_id = ? AND i.deleted = 0 AND i.kind IN ('todo', 'wish')
         AND e.type = 'stored' AND e.source_kind IN ('meeting', 'thread')`,
    )
    .all(projectId);
  const meetingTitle = db.query<{ title: string | null }, [number]>("SELECT title FROM note_sync_state WHERE note_id = ?");
  const creators = new Map<string, { from: DerivedFrom; origin: ItemOrigin }>();
  const derived = new Map<string, DerivedItem>();
  for (const row of rows) {
    const written = writtenItems(db, `${projectId}\0${row.event_id}`, row.payload_json);
    const item = written?.items.get(row.item_id);
    if (!written || !item) continue;
    let creator = creators.get(row.event_id);
    if (!creator) {
      const { noteId, threadId, link, ...logged } = written.creator;
      const current = noteId === null ? null : meetingTitle.get(noteId)?.title?.trim();
      const from = current ? { ...logged, title: current } : logged;
      const origin: ItemOrigin = noteId !== null
        ? { kind: "meeting", noteId, title: from.title }
        : { kind: "thread", threadId: threadId ?? "", title: from.title, link };
      creator = { from, origin };
      creators.set(row.event_id, creator);
    }
    derived.set(row.item_id, { ...item, ...creator });
  }
  return derived;
}

// Live items the owner added in the app (a to-do or wish whose first logged event is the app's own add).
export function listUserAddedItems(db: Database, projectId: string): Set<string> {
  const rows = db
    .query<{ item_id: string }, [string]>(
      `SELECT i.item_id FROM item_index i
       JOIN activity_events e ON e.project_id = i.project_id AND e.event_id = i.owner_event_id
       WHERE i.project_id = ? AND i.deleted = 0 AND i.kind IN ('todo', 'wish') AND e.source_kind = 'app'
         AND (e.type = 'stored' OR e.item_kind IN ('todo.add', 'wish.add'))`,
    )
    .all(projectId);
  return new Set(rows.map((row) => row.item_id));
}

// The item's creator: its derived origin, else the owner when they added it in the app.
export function itemOrigin(derived: DerivedItems, userAdded: ReadonlySet<string>, itemId: string): ItemOrigin | null {
  return derived.get(itemId)?.origin ?? (userAdded.has(itemId) ? { kind: "user" } : null);
}

const sameIds = (a: readonly string[], b: readonly string[]) => [...new Set(a)].sort().join("\0") === [...new Set(b)].sort().join("\0");

// A to-do is PA's until the user rewords it or changes its note or wish links; a status change alone keeps it PA's.
export function derivedTodoFrom(items: DerivedItems, itemId: string, current: DerivedTodoCheck): DerivedFrom | null {
  const item = items.get(itemId);
  if (item?.kind !== "todo" || current.note?.trim()) return null;
  const linksKept = sameIds(item.wishIds, current.wishIds) && (item.wishIds.length === 0 || item.coverage === current.coverage);
  return linksKept && oneLine(current.text) === oneLine(item.text) ? item.from : null;
}

// A wish row claims only its headline: PA's until the user rewords it or adds a note; detail lines are body text.
export function derivedWishFrom(items: DerivedItems, itemId: string, current: { textMd: string; note: string | null }): DerivedFrom | null {
  const item = items.get(itemId);
  if (item?.kind !== "wish" || current.note?.trim()) return null;
  const headline = oneLine(current.textMd);
  return item.headlines.some((written) => oneLine(written) === headline) ? item.from : null;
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

export function listInactiveMeetingTodoTexts(db: Database, projectId: string, noteId: number): string[] {
  const rows = db
    .query<{ text: string; original_text: string | null }, [string, string, number]>(
      `SELECT DISTINCT i.text,
         (SELECT item.value ->> 'text' FROM json_each(owner.payload_json, '$.items') item
          WHERE item.value ->> 'kind' = 'todo.add' AND item.value ->> 'id' = i.item_id
          LIMIT 1) AS original_text
       FROM item_index i
       LEFT JOIN activity_events owner ON owner.project_id = i.project_id AND owner.event_id = i.owner_event_id
       LEFT JOIN item_tombstones tomb ON tomb.project_id = i.project_id AND tomb.item_id = i.item_id
         AND tomb.source_kind = 'meeting' AND tomb.source_id = ?2 AND tomb.item_kind IN ('todo', 'todo.add')
       WHERE i.project_id = ?1 AND i.kind = 'todo' AND (
         tomb.item_id IS NOT NULL OR (
           (i.deleted = 1 OR i.status = 'done') AND (
             (i.source_kind = 'meeting' AND i.source_id = ?2)
             OR (owner.source_kind = 'meeting' AND owner.source_id = ?2)
             OR (owner.type = 'stored' AND owner.source_kind = 'app' AND EXISTS (
               SELECT 1 FROM json_each(owner.payload_json, '$.items') item
               WHERE item.value ->> 'kind' = 'todo.add' AND item.value ->> 'id' = i.item_id AND item.value ->> 'noteId' = ?3
             ))
           )
         )
       )`,
    )
    .all(projectId, String(noteId), noteId);
  // Include original creation wording alongside current text so renamed-then-deleted tasks stay excluded.
  const texts = new Set<string>();
  for (const row of rows) {
    if (row.text) texts.add(row.text);
    if (row.original_text) texts.add(row.original_text);
  }
  return [...texts].sort();
}

export function getProjectKnownIds(db: Database, projectId: string): Set<string> {
  const rows = db
    .query<{ item_id: string }, [string]>("SELECT item_id FROM item_index WHERE project_id = ?")
    .all(projectId);
  return new Set(rows.map((r) => r.item_id));
}

function latestActiveStatusTs(db: Database, projectId: string, itemId: string): string | null {
  const rows = db
    .query<{ payload_json: string }, [string, string]>(
      `SELECT a.payload_json FROM activity_events a
       WHERE a.project_id = ? AND a.item_id = ? AND a.type = 'applied'
         AND a.item_kind IN ('todo.done', 'todo.set', 'wish.status', 'wish.set', 'todo.add', 'wish.add')
         AND NOT EXISTS (
           SELECT 1 FROM activity_events u
           WHERE u.project_id = a.project_id AND u.type = 'undone'
             AND u.stored_event_id = a.stored_event_id AND u.item_id = a.item_id
             AND (u.item_kind IS NULL OR u.item_kind = a.item_kind)
         )
       ORDER BY a.ts DESC, a.rowid DESC`,
    )
    .all(projectId, itemId);
  for (const row of rows) {
    try {
      const parsed = AppliedEventSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) continue;
      if ((parsed.data.kind === "todo.set" || parsed.data.kind === "wish.set") && parsed.data.status === undefined) {
        continue;
      }
      return parsed.data.source.occurredAt;
    } catch {
      // Skip malformed payloads.
    }
  }
  return null;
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
  const baseKind = itemKind.split(".")[0] ?? itemKind;
  const isCreation = itemKind.endsWith(".add") || itemKind === baseKind;
  const byId = isCreation
    ? db
        .query<{ item_id: string }, [string, string, string, string, string, string]>(
          "SELECT item_id FROM item_tombstones WHERE project_id = ? AND item_id = ? AND source_kind = ? AND source_id = ? AND item_kind IN (?, ?)",
        )
        .get(projectId, itemId, sourceKind, sourceId, itemKind, baseKind)
    : db
        .query<{ item_id: string }, [string, string, string, string, string]>(
          "SELECT item_id FROM item_tombstones WHERE project_id = ? AND item_id = ? AND source_kind = ? AND source_id = ? AND item_kind = ?",
        )
        .get(projectId, itemId, sourceKind, sourceId, itemKind);
  if (byId) return true;
  // Also check undone activity_events directly so multiple undone kinds on the same (item_id, source) never collide.
  const undoneRow = db
    .query<{ event_id: string }, [string, string, string, string, string]>(
      `SELECT event_id FROM activity_events
       WHERE project_id = ? AND type = 'undone' AND source_kind = ? AND source_id = ? AND item_id = ? AND item_kind = ?
       LIMIT 1`,
    )
    .get(projectId, sourceKind, sourceId, itemId, itemKind);
  if (undoneRow) return true;
  if (quote) {
    const norm = normalizeQuote(quote);
    if (norm) {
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

// Finds the original non-app creator (sourceKind, sourceId, itemKind, quote) of an item from its stored creation event.
export function findOriginalCreatorForItem(
  db: Database,
  projectId: string,
  itemId: string,
): { sourceKind: string; sourceId: string; itemKind: string; quote: string | null } | null {
  const rows = db
    .query<{ source_kind: string; source_id: string; payload_json: string }, [string]>(
      `SELECT source_kind, source_id, payload_json FROM activity_events
       WHERE project_id = ? AND type = 'stored' AND source_kind NOT IN ('app', 'file')
       ORDER BY ts ASC, rowid ASC`,
    )
    .all(projectId);
  for (const row of rows) {
    try {
      const parsed = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) continue;
      for (const item of parsed.data.items) {
        if (item.id === itemId && (item.kind === "todo.add" || item.kind === "wish.add")) {
          return {
            sourceKind: row.source_kind,
            sourceId: row.source_id,
            itemKind: item.kind === "todo.add" ? "todo" : "wish",
            quote: "quote" in item && item.quote ? item.quote : null,
          };
        }
      }
    } catch {
      // Skip malformed stored payloads.
    }
  }
  return null;
}

// Looks up the original verbatim quote from the stored event that created an item (used for human-delete tombstones).
export function findStoredQuoteForItem(
  db: Database,
  projectId: string,
  itemId: string,
  sourceKind: string,
  sourceId: string,
): string | null {
  const rows = db
    .query<{ payload_json: string }, [string, string, string]>(
      `SELECT payload_json FROM activity_events
       WHERE project_id = ? AND type = 'stored' AND source_kind = ? AND source_id = ?
       ORDER BY ts DESC, rowid DESC`,
    )
    .all(projectId, sourceKind, sourceId);
  for (const row of rows) {
    try {
      const parsed = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) continue;
      for (const item of parsed.data.items) {
        if (item.id === itemId && "quote" in item && item.quote) return item.quote;
      }
    } catch {
      // Skip malformed stored payloads.
    }
  }
  return null;
}

// True iff itemId was created by (sourceKind, sourceId) (or migrated as owned) and NEVER modified by any other source.
export function isItemSolelyOwnedBySource(
  db: Database,
  projectId: string,
  itemId: string,
  sourceKind: string,
  sourceId: string,
): boolean {
  const indexed = getIndexedItem(db, projectId, itemId);
  if (!indexed || indexed.deleted || indexed.sourceKind !== sourceKind || indexed.sourceId !== sourceId) return false;
  // Verify a creation event (todo.add/wish.add in a stored event or migrated ownership) from this source.
  const storedRows = db
    .query<{ payload_json: string; migrated: number }, [string, string, string]>(
      `SELECT payload_json, migrated FROM activity_events
       WHERE project_id = ? AND type = 'stored' AND source_kind = ? AND source_id = ?`,
    )
    .all(projectId, sourceKind, sourceId);
  let createdBySource = false;
  for (const row of storedRows) {
    try {
      const parsed = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) continue;
      if (parsed.data.items.some((item) => item.id === itemId && (item.kind === "todo.add" || item.kind === "wish.add"))) {
        createdBySource = true;
        break;
      }
    } catch {
      // Skip malformed stored payloads.
    }
  }
  if (!createdBySource) return false;
  // Refuse sole ownership if any DIFFERENT source applied a status, text, or detail mutation to this item.
  const otherMutation = db
    .query<{ event_id: string }, [string, string, string, string]>(
      `SELECT event_id FROM activity_events
       WHERE project_id = ? AND item_id = ? AND type = 'applied'
         AND item_kind IN ('todo.done', 'todo.set', 'wish.status', 'wish.set', 'wish.detail')
         AND NOT (source_kind = ? AND source_id = ?)
       LIMIT 1`,
    )
    .get(projectId, itemId, sourceKind, sourceId);
  return otherMutation === null;
}

export function getStoredEventById(db: Database, projectId: string, eventId: string): StoredEvent | null {
  const row = db
    .query<{ payload_json: string }, [string, string]>(
      "SELECT payload_json FROM activity_events WHERE project_id = ? AND event_id = ? AND type = 'stored' LIMIT 1",
    )
    .get(projectId, eventId);
  if (!row) return null;
  try {
    const parsed = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Returns the latest stored event for a given source (preferring non-migrated, falling back to migrated for legacy resyncs).
export function getLatestStoredEventForSource(
  db: Database,
  projectId: string,
  sourceKind: string,
  sourceId: string,
): StoredEvent | null {
  const row = db
    .query<{ payload_json: string }, [string, string, string]>(
      `SELECT payload_json FROM activity_events
       WHERE project_id = ? AND type = 'stored' AND source_kind = ? AND source_id = ?
       ORDER BY migrated ASC, ts DESC, rowid DESC LIMIT 1`,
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

// Returns the latest actual status-change timestamp (ms) for an item, ignoring earlier events from the excluded source (§2).
export function getLastStatusTsExcludingSource(
  db: Database,
  projectId: string,
  itemId: string,
  excludeSourceKind: string,
  excludeSourceId: string,
): number {
  const rows = db
    .query<{ payload_json: string }, [string, string, string, string]>(
      `SELECT a.payload_json FROM activity_events a
       WHERE a.project_id = ? AND a.item_id = ? AND a.type = 'applied'
         AND a.item_kind IN ('todo.done', 'todo.set', 'wish.status', 'wish.set', 'todo.add', 'wish.add')
         AND NOT (a.source_kind = ? AND a.source_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM activity_events u
           WHERE u.project_id = a.project_id AND u.type = 'undone'
             AND u.stored_event_id = a.stored_event_id AND u.item_id = a.item_id
             AND (u.item_kind IS NULL OR u.item_kind = a.item_kind)
         )`,
    )
    .all(projectId, itemId, excludeSourceKind, excludeSourceId);
  let latest = NaN;
  for (const row of rows) {
    try {
      const parsed = AppliedEventSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) continue;
      // Text-only todo.set / wish.set edits without a status field are NOT status changes.
      if ((parsed.data.kind === "todo.set" || parsed.data.kind === "wish.set") && parsed.data.status === undefined) {
        continue;
      }
      const ms = Date.parse(parsed.data.source.occurredAt);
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
  pendingClearTimeline?: boolean;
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
    const pendingClearTimeline = Boolean(parsed.clearTimeline && !settledItems.has(TIMELINE_CLEAR_SENTINEL));
    if (pendingItemIds.size > 0 || pendingRemoveIds.size > 0 || pendingClearTimeline) {
      out.push({ event: parsed, pendingItemIds, pendingRemoveIds, pendingClearTimeline });
    }
  }
  return out;
}

// Whether the item's latest logged change is a user delete from `fileRel` that took out exactly `run`; the restore it allows is logged, so it works once.
export function canRestoreRun(db: Database, projectId: string, itemId: string, fileRel: string, run: readonly string[]): boolean {
  const row = db
    .query<{ type: string; item_kind: string | null; reason: string | null; file_rel: string | null; payload_json: string }, [string, string]>(
      `SELECT type, item_kind, reason, file_rel, payload_json FROM activity_events
       WHERE project_id = ? AND item_id = ? AND type IN ('applied', 'undone')
       ORDER BY ts DESC, rowid DESC LIMIT 1`,
    )
    .get(projectId, itemId);
  if (!row || row.file_rel !== fileRel) return false;
  if (row.type === "applied" ? row.item_kind !== "todo.delete" : row.reason !== "deleted_by_user") return false;
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    return false;
  }
  const event = ActivityEventSchema.safeParse(payload);
  const deleted = event.success && "run" in event.data ? event.data.run : undefined;
  return deleted !== undefined && sameRun(deleted, run);
}
