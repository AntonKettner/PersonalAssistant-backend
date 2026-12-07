import { type Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join, relative, sep } from "node:path";
import { canonicalizePath } from "@pa/shared/paths";
import { z } from "zod";
import { adoptTodoFile } from "../todos/adopt";
import { parseTodoLines } from "../todos/parser";
import { readTodos } from "../todos/todos";
import { appendLogEvents, type ActivityEvent, type LogItem } from "./activityLog";
import { indexLogEvents } from "./activityIndex";
import { classifyListWrite } from "./fileMap";
import { parseTrailingMarker, stripPaMarkerFromLine } from "./markers";
import { type ProjectRegistry } from "./registry";
import { getKv, setKv } from "./state";

const MIGRATION_KEY = "ownership_migrated_v1";

const sha256 = (value: string) => Bun.CryptoHasher.hash("sha256", value, "hex");

export const todoOwnershipHash = (line: string): string => sha256(stripPaMarkerFromLine(line));

export function todoOwnershipToken(line: string): string {
  const withoutBom = line.startsWith("\uFEFF") ? line.slice(1) : line;
  const ending = /\r?\n$/.exec(withoutBom)?.[0] ?? "";
  const body = ending ? withoutBom.slice(0, -ending.length) : withoutBom;
  const parsed = parseTrailingMarker(body);
  const hash = todoOwnershipHash(line);
  return parsed.marker?.id ? `id:${parsed.marker.id}:${hash}` : hash;
}

// Legacy hash matcher kept strictly inside the one-time migrator to resolve pre-C3 token lists to item IDs.
export function matchesTodoOwnershipHash(line: string, noteId: number, storedHashes: readonly string[]): boolean {
  if (storedHashes.length === 0) return false;
  const withoutBom = line.startsWith("\uFEFF") ? line.slice(1) : line;
  const ending = /\r?\n$/.exec(withoutBom)?.[0] ?? "";
  const body = ending ? withoutBom.slice(0, -ending.length) : withoutBom;
  const parsed = parseTrailingMarker(body);
  const contentHash = todoOwnershipHash(line);
  if (parsed.marker?.id) {
    if (storedHashes.includes(`id:${parsed.marker.id}:${contentHash}`)) return true;
    const withBomHash = sha256(`\uFEFF${parsed.bodyBeforeMarker}${parsed.trailingSpaces}${ending}`);
    if (storedHashes.includes(`id:${parsed.marker.id}:${withBomHash}`)) return true;
  }
  const legacyOnly = storedHashes.filter((entry) => !entry.startsWith("id:"));
  if (legacyOnly.length === 0) return false;
  if (
    legacyOnly.includes(contentHash) ||
    legacyOnly.includes(sha256(line)) ||
    legacyOnly.includes(sha256(withoutBom)) ||
    legacyOnly.includes(sha256(`\uFEFF${withoutBom}`))
  ) {
    return true;
  }
  if (parsed.marker && !parsed.marker.legacy && parsed.marker.noteId === noteId) {
    const withSameSpacing = `${parsed.bodyBeforeMarker}${parsed.leadingSpaces}<!-- pa:n${noteId} -->${parsed.trailingSpaces}${ending}`;
    if (legacyOnly.includes(sha256(withSameSpacing)) || legacyOnly.includes(sha256(`\uFEFF${withSameSpacing}`))) return true;
    const canonicalLegacy = `${parsed.bodyBeforeMarker.replace(/[ \t]+$/, "")} <!-- pa:n${noteId} -->${parsed.trailingSpaces}${ending}`;
    if (canonicalLegacy !== withSameSpacing && (legacyOnly.includes(sha256(canonicalLegacy)) || legacyOnly.includes(sha256(`\uFEFF${canonicalLegacy}`)))) return true;
  }
  return false;
}

const LegacyOwnershipSchema = z.object({
  todos: z.array(z.string()).optional(),
  todosPath: z.string().optional(),
  projectId: z.string().optional(),
  projectRoot: z.string().optional(),
}).passthrough();

const LegacyReplaySchema = z.object({
  routeId: z.string().optional(),
  pendingTodos: z.array(z.string()).optional(),
  pendingTodosSha: z.string().optional(),
  pendingTodosPath: z.string().optional(),
  pendingAdds: z.record(z.string(), z.string()).optional(),
}).passthrough();

const LegacyTriageSchema = z.object({
  root: z.string(),
  route: z.object({ id: z.string(), todos_path: z.string() }).passthrough(),
  ownership: LegacyOwnershipSchema,
}).passthrough();

type LegacyClaim = {
  noteId: number;
  projectId: string;
  projectRoot: string;
  tokens: Set<string>;
  hintPaths: Set<string>;
};

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolveRegistryProject(
  db: Database,
  registry: ProjectRegistry,
  storedId: string | null | undefined,
  storedRoot: string | null | undefined,
): { id: string; root: string } | null {
  if (storedId) {
    const direct = registry.resolve(storedId, storedRoot ?? undefined, false);
    if (direct?.root) return { id: direct.route.id, root: direct.root };
    try {
      const alias = db
        .query<{ project_id: string }, [string]>("SELECT project_id FROM project_alias WHERE id = ? LIMIT 1")
        .get(storedId);
      if (alias) {
        const mapped = registry.resolve(alias.project_id, undefined, false);
        if (mapped?.root) return { id: mapped.route.id, root: mapped.root };
      }
    } catch {
      // Ignore if project_alias does not exist in minimal DBs.
    }
  }
  return null;
}

// One-way migrator: reads the 4 legacy ownership stores once, resolves tokens to item IDs, writes synthetic log events, and stops writing legacy fields.
export function migrateLegacyOwnership(options: {
  db: Database;
  registry: ProjectRegistry;
  allowedRoots: readonly string[];
  homeDir?: string;
  now?: () => number;
}): { ran: boolean; migratedItems: number; skippedAmbiguous: number } {
  const { db, registry, allowedRoots, homeDir, now = Date.now } = options;
  if (getKv(db, MIGRATION_KEY) === "1") {
    return { ran: false, migratedItems: 0, skippedAmbiguous: 0 };
  }

  const claims = new Map<string, LegacyClaim>();
  const addClaim = (
    noteId: number,
    project: { id: string; root: string },
    tokens: readonly string[],
    hintPath?: string,
  ) => {
    if (tokens.length === 0) return;
    const key = `${project.id}:${noteId}`;
    const existing = claims.get(key) ?? {
      noteId,
      projectId: project.id,
      projectRoot: project.root,
      tokens: new Set<string>(),
      hintPaths: new Set<string>(),
    };
    for (const token of tokens) existing.tokens.add(token);
    if (hintPath) existing.hintPaths.add(hintPath);
    claims.set(key, existing);
  };

  const noteRoute = (noteId: number): { id: string; root: string } | null => {
    try {
      const row = db
        .query<{ routed_project_id: string | null; routed_root: string | null }, [number]>(
          "SELECT routed_project_id, routed_root FROM note_sync_state WHERE note_id = ?",
        )
        .get(noteId);
      if (!row?.routed_project_id) return null;
      return resolveRegistryProject(db, registry, row.routed_project_id, row.routed_root);
    } catch {
      return null;
    }
  };

  // 1. kv_state: openwhispr_ownership:*
  const ownershipRows = db
    .query<{ key: string; value: string }, []>("SELECT key, value FROM kv_state WHERE key LIKE 'openwhispr_ownership:%'")
    .all();
  for (const row of ownershipRows) {
    const noteId = Number(row.key.slice("openwhispr_ownership:".length));
    if (!Number.isSafeInteger(noteId)) continue;
    const parsed = LegacyOwnershipSchema.safeParse(parseJson(row.value));
    if (!parsed.success || !parsed.data.todos || parsed.data.todos.length === 0) continue;
    const project =
      resolveRegistryProject(db, registry, parsed.data.projectId, parsed.data.projectRoot) ?? noteRoute(noteId);
    if (project) addClaim(noteId, project, parsed.data.todos, parsed.data.todosPath);
  }

  // 2. kv_state: openwhispr_synthesis:* (pendingTodos*)
  const replayRows = db
    .query<{ key: string; value: string }, []>("SELECT key, value FROM kv_state WHERE key LIKE 'openwhispr_synthesis:%'")
    .all();
  for (const row of replayRows) {
    const noteId = Number(row.key.slice("openwhispr_synthesis:".length));
    if (!Number.isSafeInteger(noteId)) continue;
    const parsed = LegacyReplaySchema.safeParse(parseJson(row.value));
    if (!parsed.success || !parsed.data.pendingTodos || parsed.data.pendingTodos.length === 0) continue;
    const project = resolveRegistryProject(db, registry, parsed.data.routeId, undefined) ?? noteRoute(noteId);
    if (project) addClaim(noteId, project, parsed.data.pendingTodos, parsed.data.pendingTodosPath);
  }

  // 3. triage_items.ownership_json.todos
  const triageRows = db
    .query<{ id: string; note_id: number; ownership_json: string }, []>(
      "SELECT id, note_id, ownership_json FROM triage_items WHERE status = 'pending' AND ownership_json IS NOT NULL",
    )
    .all();
  for (const row of triageRows) {
    const parsed = LegacyTriageSchema.safeParse(parseJson(row.ownership_json));
    if (!parsed.success || !parsed.data.ownership.todos || parsed.data.ownership.todos.length === 0) continue;
    const project =
      resolveRegistryProject(db, registry, parsed.data.route.id, parsed.data.root) ?? noteRoute(row.note_id);
    const hintPath = parsed.data.ownership.todosPath ?? join(parsed.data.root, parsed.data.route.todos_path);
    if (project) addClaim(row.note_id, project, parsed.data.ownership.todos, hintPath);
  }

  let migratedItems = 0;
  let skippedAmbiguous = 0;
  const nowMs = now();
  const ts = new Date(nowMs).toISOString();

  for (const claim of claims.values()) {
    const canonicalRoot = canonicalizePath(claim.projectRoot, homeDir);
    const map = registry.effectiveMap(claim.projectId, true);
    const filesToScan = new Map<string, string>();
    if (map) {
      for (const entry of [map.todo_target, ...map.todos]) {
        const decision = classifyListWrite(entry, (rel) => registry.isFileWriteAllowed(claim.projectId, rel));
        if (decision.readable && decision.absPath) {
          filesToScan.set(decision.absPath, decision.relPath);
        }
      }
    }
    for (const hint of claim.hintPaths) {
      const rel = relative(canonicalRoot, hint);
      if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/") && !filesToScan.has(hint)) {
        filesToScan.set(hint, rel);
      }
    }

    type CandidateTask = { fileRel: string; line: string; id: string | null; text: string; done: boolean };
    const candidates: CandidateTask[] = [];
    for (const [absPath, fileRel] of filesToScan) {
      try {
        let file = readTodos(absPath);
        if (!file) continue;
        let parsed = parseTodoLines(file.text, "Todos file");
        // Adopt writable files that still hold pre-adoption legacy `<!-- pa:n<id> -->` markers so unique hits resolve to stable item IDs.
        const hasLegacyForNote = parsed.tasks.some((t) => t.marker?.noteId === claim.noteId && (t.marker.legacy || t.marker.id === null));
        if (hasLegacyForNote && map) {
          const entry = map.todo_target.path === fileRel ? map.todo_target : map.todos.find((e) => e.path === fileRel);
          if (entry) {
            const decision = classifyListWrite(entry, (rel) => registry.isFileWriteAllowed(claim.projectId, rel));
            if (decision.writable) {
              const adopted = adoptTodoFile({
                projectRoot: canonicalRoot,
                projectId: claim.projectId,
                allowedRoots,
                relPath: decision.relPath,
                absPath: decision.absPath,
                policy: decision.policy,
                homeDir,
              });
              if (adopted.status === "adopted") {
                file = { text: adopted.content, editable: true };
                parsed = parseTodoLines(file.text, "Todos file");
              }
            }
          }
        }
        for (const task of parsed.tasks) {
          if (task.marker?.noteId !== claim.noteId) continue;
          candidates.push({
            fileRel,
            line: parsed.lines[task.index] ?? "",
            id: task.marker.id,
            text: task.text,
            done: task.done,
          });
        }
      } catch {
        // Ignore unreadable or unparseable files during migration.
      }
    }

    const storedItems: LogItem[] = [];
    const followUpEvents: ActivityEvent[] = [];
    const seenIds = new Set<string>();
    const source = { kind: "meeting" as const, noteId: claim.noteId, occurredAt: ts };
    const storedEventId = randomUUID();

    for (const token of claim.tokens) {
      const hits = candidates.filter((c) => matchesTodoOwnershipHash(c.line, claim.noteId, [token]));
      if (hits.length === 1 && hits[0]!.id) {
        const hit = hits[0]!;
        if (seenIds.has(hit.id!)) continue;
        seenIds.add(hit.id!);
        storedItems.push({
          id: hit.id!,
          kind: "todo.add",
          file: hit.fileRel,
          text: hit.text,
        });
        followUpEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "applied",
          ts,
          storedEventId,
          source,
          itemId: hit.id!,
          kind: "todo.add",
          file: hit.fileRel,
          text: hit.text,
          status: hit.done ? "done" : "open",
          migrated: true,
        });
        migratedItems++;
      } else {
        skippedAmbiguous++;
        followUpEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          source,
          kind: "todo.add",
          reason: "ambiguous",
          migrated: true,
        });
      }
    }

    const events: ActivityEvent[] = [
      ...(storedItems.length > 0
        ? [
            {
              v: 1 as const,
              eventId: storedEventId,
              type: "stored" as const,
              ts,
              source,
              items: storedItems,
              migrated: true,
            },
          ]
        : []),
      ...followUpEvents,
    ];
    if (events.length > 0) {
      try {
        appendLogEvents(canonicalRoot, claim.projectId, allowedRoots, events, homeDir);
      } catch {
        // If project dir is currently read-only or unavailable, still index so state is consistent.
      }
      indexLogEvents(db, claim.projectId, events, nowMs);
    }
  }

  // Strip legacy todo ownership fields and mark migration complete so legacy stores are never read again.
  db.transaction(() => {
    for (const row of ownershipRows) {
      const obj = parseJson(row.value);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const copy = { ...(obj as Record<string, unknown>) };
        delete copy.todos;
        delete copy.todosPath;
        setKv(db, row.key, JSON.stringify(copy), nowMs);
      }
    }
    for (const row of replayRows) {
      const obj = parseJson(row.value);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const copy = { ...(obj as Record<string, unknown>) };
        delete copy.pendingTodos;
        delete copy.pendingTodosSha;
        delete copy.pendingTodosPath;
        delete copy.pendingAdds;
        setKv(db, row.key, JSON.stringify(copy), nowMs);
      }
    }
    for (const row of triageRows) {
      const obj = parseJson(row.ownership_json);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const record = obj as Record<string, unknown>;
        if (record.ownership && typeof record.ownership === "object" && !Array.isArray(record.ownership)) {
          const own = { ...(record.ownership as Record<string, unknown>) };
          delete own.todos;
          delete own.todosPath;
          db.run("UPDATE triage_items SET ownership_json = ? WHERE id = ?", [
            JSON.stringify({ ...record, ownership: own }),
            row.id,
          ]);
        }
      }
    }
    setKv(db, MIGRATION_KEY, "1", nowMs);
  })();

  return { ran: true, migratedItems, skippedAmbiguous };
}
