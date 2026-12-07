import { Database } from "bun:sqlite";
import { type AppConfig, type ProjectRoute } from "@pa/shared";
import { expandHome } from "@pa/shared/paths";
import { z } from "zod";

const RequiredColumns = {
  folders: ["id", "name", "space_id", "account_id", "deleted_at"],
  notes: ["id", "title", "content", "enhanced_content", "transcript", "note_type", "folder_id", "space_id",
    "account_id", "created_at", "updated_at", "deleted_at"],
  speaker_mappings: ["note_id", "speaker_id", "display_name"],
};

export function checkOpenWhisprSchema(db: Database): void {
  for (const [table, required] of Object.entries(RequiredColumns)) {
    const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
    if (!required.every((column) => columns.has(column))) throw new Error(`Unsupported OpenWhispr schema: ${table}`);
  }
}

const Folder = z.object({ id: z.int().positive(), name: z.string() });
const Note = z.object({
  id: z.int().positive(), folder_id: z.int().positive(), folder_name: z.string(),
  space_id: z.int().nullable(), account_id: z.string().nullable(), created_at: z.string().nullable(),
  title: z.string(), content: z.string(), transcript: z.string(),
});
const Speaker = z.object({
  note_id: z.int().positive(), speaker_id: z.union([z.string(), z.number()]), display_name: z.string().nullable(),
});

const Session = z.object({ note_id: z.coerce.number().int().positive(), sessions: z.int(), finalized: z.int(), rev: z.coerce.number().int() });
const SESSION_COLUMNS = ["note_id", "state", "published_rev"];

// Sections-mode recordings only; `finalized` is true when every session row of the note is finalized.
export type NoteSession = { finalized: boolean; publishedRev: number };
export type OpenWhisprNote = z.infer<typeof Note> & { speakers: ReadonlyMap<string, string>; session: NoteSession | null };
export type OpenWhisprSnapshot = { folders: z.infer<typeof Folder>[]; notes: OpenWhisprNote[] };

export function folderKey(value: string): string {
  return value.trim().toLowerCase();
}

export function createOpenWhisprReader(options: {
  config: () => AppConfig["openwhispr"];
  routes: () => readonly ProjectRoute[];
  homeDir?: string;
  log?: (event: "openwhispr.schema" | "openwhispr.read") => void;
}) {
  let checked = false;
  let checkedPath = "";

  return function readOpenWhispr(noteId: number | null = null,
    scopeOptions?: { meetingsOnly?: true; limit?: number; routes?: readonly ProjectRoute[] }): OpenWhisprSnapshot | null {
    const config = options.config();
    const path = expandHome(config.db_path, options.homeDir);
    if (path !== checkedPath) checked = false;
    let db: Database | undefined;
    let schemaCheck = false;
    try {
      db = new Database(path, { readonly: true, strict: true });
      db.exec("PRAGMA busy_timeout = 500");
      return db.transaction((reader: Database) => {
        if (!checked) {
          schemaCheck = true;
          checkOpenWhisprSchema(reader);
          checked = true;
          checkedPath = path;
          schemaCheck = false;
        }
        const folderNames = new Set(scopeOptions?.meetingsOnly ? [] :
          (scopeOptions?.routes ?? options.routes()).flatMap((route) => route.openwhispr_folders.map(folderKey)));
        if (config.folder_id === null) folderNames.add(folderKey(config.meetings_folder));
        const folders = z.array(Folder).parse(reader.query(`SELECT id, name FROM folders
          WHERE deleted_at IS NULL AND (?1 IS NULL OR space_id = ?1) AND (?2 IS NULL OR account_id = ?2)
          ORDER BY id`).all(config.space_id, config.account_id)).filter(
          (folder) => folder.id === config.folder_id || folderNames.has(folderKey(folder.name)));
        const scope = `FROM notes n JOIN folders f ON n.folder_id = f.id
          AND n.space_id IS f.space_id AND n.account_id IS f.account_id
          WHERE n.deleted_at IS NULL AND f.deleted_at IS NULL AND f.id IN (SELECT value FROM json_each(?1))
          AND (?2 IS NULL OR n.space_id = ?2) AND (?3 IS NULL OR n.account_id = ?3) AND (?4 IS NULL OR n.id = ?4)`;
        const bindings: [string, number | null, string | null, number | null] = [
          JSON.stringify(folders.map(({ id }) => id)), config.space_id, config.account_id, noteId,
        ];
        const noteRows = z.array(Note).parse(reader.query(`SELECT n.id, n.folder_id, f.name AS folder_name, n.space_id, n.account_id,
          CAST(n.created_at AS TEXT) AS created_at, COALESCE(n.title, '') AS title,
          COALESCE(n.content, '') AS content, COALESCE(n.transcript, '') AS transcript ${scope}
          ORDER BY n.id ${scopeOptions?.meetingsOnly ? "DESC" : "ASC"} LIMIT ?5`).all(...bindings, scopeOptions?.limit ?? -1));
        const ids = JSON.stringify(noteRows.map(({ id }) => id));
        const speakerRows = z.array(Speaker).parse(reader.query(`SELECT s.note_id, s.speaker_id, s.display_name
          FROM speaker_mappings s WHERE s.note_id IN (SELECT value FROM json_each(?)) ORDER BY s.speaker_id`).all(ids));
        const speakers = new Map<number, Map<string, string>>();
        for (const row of speakerRows) {
          if (!row.display_name?.trim()) continue;
          const labels = speakers.get(row.note_id) ?? new Map<string, string>();
          labels.set(String(row.speaker_id), row.display_name);
          speakers.set(row.note_id, labels);
        }
        const sessions = new Map<number, NoteSession>();
        if (reader.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meeting_sessions'").get()) {
          const columns = new Set(reader.query<{ name: string }, []>("PRAGMA table_info(meeting_sessions)").all().map(({ name }) => name));
          if (!SESSION_COLUMNS.every((column) => columns.has(column))) throw new Error("Unsupported OpenWhispr schema: meeting_sessions");
          const sessionRows = z.array(Session).parse(reader.query(`SELECT note_id, COUNT(*) AS sessions,
            SUM(CASE WHEN state = 'finalized' THEN 1 ELSE 0 END) AS finalized, MAX(COALESCE(published_rev, 0)) AS rev
            FROM meeting_sessions WHERE note_id IN (SELECT value FROM json_each(?)) GROUP BY note_id`).all(ids));
          for (const row of sessionRows) sessions.set(row.note_id, { finalized: row.finalized === row.sessions, publishedRev: row.rev });
        }
        const notes = noteRows.map((row) => ({
          ...row, speakers: speakers.get(row.id) ?? new Map<string, string>(), session: sessions.get(row.id) ?? null,
        }));
        return { folders, notes };
      })(db);
    } catch {
      options.log?.(schemaCheck ? "openwhispr.schema" : "openwhispr.read");
      return null;
    } finally {
      db?.close();
    }
  };
}

export type OpenWhisprReader = ReturnType<typeof createOpenWhisprReader>;

export function transcriptHash(note: Pick<OpenWhisprNote, "transcript">): string {
  return Bun.CryptoHasher.hash("sha256", note.transcript, "hex");
}
