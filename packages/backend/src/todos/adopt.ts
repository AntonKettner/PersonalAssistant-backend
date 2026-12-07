import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { validateRelativeSubpath } from "@pa/shared";
import { canonicalizePath } from "@pa/shared/paths";
import { ensurePersonalAssistantDir, inspectPathSegments, writePreAdoptionSnapshot } from "../core/fileMap";
import { formatPaMarker, generateItemId, matchesTodoOwnershipHash, todoOwnershipToken } from "../core/markers";
import {
  atomicTempName,
  atomicWrite,
  assertGitIgnored,
  ensureDirGitIgnored,
  PathSafetyError,
  readRegularFile,
  resolveSafePath,
  WriteConflictError,
} from "../core/safety";
import { isSafeMarkerStamp, parseTodoLines } from "./parser";
import { editableText, MAX_BYTES, readTodos, TodosTooLargeError, type TodosFile } from "./todos";

export type AdoptionOwnershipUpdate = {
  noteId: number;
  revoke: string[];
  replace: { from: string; to: string }[];
};

export type AdoptTodosTextResult = {
  content: string;
  changed: boolean;
  stamped: number;
  upgraded: number;
  deduplicated: number;
  ownershipUpdates: AdoptionOwnershipUpdate[];
};

function visualColumns(whitespace: string): number {
  let col = 0;
  for (const ch of whitespace) col = ch === "\t" ? col + 4 - (col % 4) : col + 1;
  return col;
}

// Strips up to `indentCols` visual columns of leading whitespace so nested items parse as top-level list items.
function dedentColumns(line: string, indentCols: number): string {
  if (indentCols <= 0) return line;
  let col = 0;
  let index = 0;
  while (col < indentCols && (line[index] === " " || line[index] === "\t")) {
    col = line[index] === "\t" ? col + 4 - (col % 4) : col + 1;
    index++;
  }
  return " ".repeat(Math.max(0, col - indentCols)) + line.slice(index);
}

// Silently stamps unmarked tasks, upgrades legacy pa:n markers, and re-ids duplicate ids; untouched lines stay byte-identical.
export function adoptTodosText(
  source: string,
  options?: {
    nextId?: (used: ReadonlySet<string>) => string;
    ownedTokensForNote?: (noteId: number) => readonly string[] | undefined;
    preEditText?: string;
    existingIds?: ReadonlySet<string>;
  },
): AdoptTodosTextResult {
  if (!source || !editableText(source)) {
    return { content: source, changed: false, stamped: 0, upgraded: 0, deduplicated: 0, ownershipUpdates: [] };
  }
  const { lines, tasks } = parseTodoLines(source);
  const allIds = new Set<string>(options?.existingIds);
  const byId = new Map<string, typeof tasks>();
  const noteIds = new Set<number>();
  for (const task of tasks) {
    if (task.marker?.noteId !== null && task.marker?.noteId !== undefined) noteIds.add(task.marker.noteId);
    if (task.marker?.id) {
      allIds.add(task.marker.id);
      const group = byId.get(task.marker.id) ?? [];
      group.push(task);
      byId.set(task.marker.id, group);
    }
  }
  // Reserve duplicate IDs for a uniquely verified owner; mark ambiguous multi-match groups so every copy is rekeyed.
  const reservedOwnerById = new Map<string, number>();
  const ambiguousIds = new Set<string>();
  const revokedByNote = new Map<number, Set<string>>();
  const markRevoked = (noteId: number, token: string) => {
    const set = revokedByNote.get(noteId) ?? new Set<string>();
    set.add(token);
    revokedByNote.set(noteId, set);
  };
  const scanAmbiguousTokens = (docLines: readonly string[], docTasks: typeof tasks) => {
    const docNotes = new Set<number>();
    for (const task of docTasks) {
      if (task.marker?.noteId !== null && task.marker?.noteId !== undefined) docNotes.add(task.marker.noteId);
    }
    for (const noteId of docNotes) {
      const tokens = options?.ownedTokensForNote?.(noteId);
      if (!tokens || tokens.length === 0) continue;
      const noteTasks = docTasks.filter((t) => t.marker?.noteId === noteId);
      for (const token of tokens) {
        const hits = noteTasks.filter((t) => matchesTodoOwnershipHash(docLines[t.index] ?? "", noteId, [token]));
        if (hits.length > 1) markRevoked(noteId, token);
      }
    }
  };
  if (options?.preEditText && options.ownedTokensForNote) {
    const pre = parseTodoLines(options.preEditText);
    scanAmbiguousTokens(pre.lines, pre.tasks);
    const preById = new Map<string, typeof pre.tasks>();
    for (const task of pre.tasks) {
      if (!task.marker?.id) continue;
      const group = preById.get(task.marker.id) ?? [];
      group.push(task);
      preById.set(task.marker.id, group);
    }
    for (const [id, group] of preById) {
      if (group.length < 2) continue;
      const matches = group.filter((task) => {
        const noteId = task.marker?.noteId;
        if (noteId === null || noteId === undefined) return false;
        const tokens = options.ownedTokensForNote?.(noteId);
        return tokens !== undefined && tokens.length > 0 && matchesTodoOwnershipHash(pre.lines[task.index] ?? "", noteId, tokens);
      });
      if (matches.length > 1) ambiguousIds.add(id);
    }
  }
  if (options?.ownedTokensForNote) scanAmbiguousTokens(lines, tasks);
  for (const [id, group] of byId) {
    if (group.length < 2 || ambiguousIds.has(id)) continue;
    const matches = group.filter((task) => {
      const noteId = task.marker?.noteId;
      if (noteId === null || noteId === undefined) return false;
      const tokens = options?.ownedTokensForNote?.(noteId);
      return tokens !== undefined && tokens.length > 0 && matchesTodoOwnershipHash(lines[task.index] ?? "", noteId, tokens);
    });
    if (matches.length === 1) reservedOwnerById.set(id, matches[0]!.index);
    else if (matches.length > 1) ambiguousIds.add(id);
  }
  // Track uniquely verified legacy tokens before upgrading lines so they can be promoted to ID-scoped tokens.
  const uniqueLegacyOwners = new Map<number, { noteId: number; tokens: string[] }>();
  if (options?.ownedTokensForNote) {
    for (const noteId of noteIds) {
      const tokens = options.ownedTokensForNote(noteId);
      if (!tokens || tokens.length === 0) continue;
      const revoked = revokedByNote.get(noteId);
      const noteTasks = tasks.filter((t) => t.marker?.noteId === noteId);
      for (const token of tokens) {
        if (token.startsWith("id:") || revoked?.has(token)) continue;
        const hits = noteTasks.filter((t) => matchesTodoOwnershipHash(lines[t.index] ?? "", noteId, [token]));
        if (hits.length === 1 && hits[0]!.marker?.legacy) {
          const entry = uniqueLegacyOwners.get(hits[0]!.index) ?? { noteId, tokens: [] };
          entry.tokens.push(token);
          uniqueLegacyOwners.set(hits[0]!.index, entry);
        }
      }
    }
  }
  const seenIds = new Set<string>(options?.existingIds);
  const alloc = options?.nextId ?? generateItemId;
  let stamped = 0;
  let upgraded = 0;
  let deduplicated = 0;

  for (const task of tasks) {
    if (!task.marker) {
      // Leave rows whose line ends inside a multiline code span, HTML comment, link, or image unstamped.
      if (task.unsafeMarkerEnd) continue;
      const id = alloc(allIds);
      const markerRaw = formatPaMarker(id);
      const body = task.bodyBeforeMarker;
      let hardBreak = "";
      let baseBody = body.replace(/[ \t]+$/, "");
      if (task.hasHardBreak) {
        const spaceBreak = / {2,}$/.exec(body);
        const backslashBreak = !spaceBreak && /([ \t]*\\)$/.exec(body);
        if (spaceBreak) {
          hardBreak = spaceBreak[0];
          baseBody = body.slice(0, -hardBreak.length).replace(/[ \t]+$/, "");
        } else if (backslashBreak) {
          hardBreak = backslashBreak[1]!;
          baseBody = body.slice(0, -hardBreak.length).replace(/[ \t]+$/, "");
        }
      }
      const candidateLine = `${task.bom}${task.indent}${task.bullet} [${task.box}] ${baseBody} ${markerRaw}${hardBreak}${task.ending}`;
      // Verify AST equivalence for multiline items or lines with Markdown punctuation that could swallow a marker.
      if (task.endLine > task.line || /[`<[\]\\]/.test(body)) {
        const indentCols = visualColumns(task.indent);
        const stripBomAndDedent = (line: string, idx: number) =>
          dedentColumns(idx === 0 && line.startsWith("\uFEFF") ? line.slice(1) : line, indentCols);
        const itemLines = lines.slice(task.index, task.endLine);
        const beforeItem = itemLines.map(stripBomAndDedent).join("");
        const afterItem = [candidateLine, ...itemLines.slice(1)].map(stripBomAndDedent).join("");
        if (!isSafeMarkerStamp(beforeItem, afterItem, markerRaw)) continue;
      }
      allIds.add(id);
      seenIds.add(id);
      lines[task.index] = candidateLine;
      stamped++;
      continue;
    }
    if (task.marker.legacy || task.marker.id === null) {
      const id = alloc(allIds);
      allIds.add(id);
      seenIds.add(id);
      // Preserve exact surrounding whitespace so legacy ownership hashes can still reconstruct the original line.
      lines[task.index] = `${task.bom}${task.indent}${task.bullet} [${task.box}] ${task.bodyBeforeMarker}${task.leadingSpaces}${formatPaMarker(id, task.marker.noteId)}${task.trailingSpaces}${task.ending}`;
      upgraded++;
      continue;
    }
    // Rekey every row in an ambiguous duplicate-ID group so no copy inherits the old owned ID.
    const reservedFor = reservedOwnerById.get(task.marker.id);
    if (ambiguousIds.has(task.marker.id) || seenIds.has(task.marker.id) || (reservedFor !== undefined && reservedFor !== task.index)) {
      const id = alloc(allIds);
      allIds.add(id);
      seenIds.add(id);
      lines[task.index] = `${task.bom}${task.indent}${task.bullet} [${task.box}] ${task.bodyBeforeMarker}${task.leadingSpaces}${formatPaMarker(id, task.marker.noteId)}${task.trailingSpaces}${task.ending}`;
      deduplicated++;
      continue;
    }
    seenIds.add(task.marker.id);
  }

  const replaceByNote = new Map<number, { from: string; to: string }[]>();
  for (const [idx, info] of uniqueLegacyOwners) {
    const newLine = lines[idx] ?? "";
    const newTok = todoOwnershipToken(newLine);
    const list = replaceByNote.get(info.noteId) ?? [];
    for (const from of info.tokens) list.push({ from, to: newTok });
    replaceByNote.set(info.noteId, list);
  }
  const updateNotes = new Set<number>([...revokedByNote.keys(), ...replaceByNote.keys()]);
  const ownershipUpdates: AdoptionOwnershipUpdate[] = [...updateNotes].map((noteId) => ({
    noteId,
    revoke: [...(revokedByNote.get(noteId) ?? [])],
    replace: replaceByNote.get(noteId) ?? [],
  }));
  const changed = stamped > 0 || upgraded > 0 || deduplicated > 0;
  return { content: changed ? lines.join("") : source, changed, stamped, upgraded, deduplicated, ownershipUpdates };
}

export function rollbackPreAdoptionSnapshot(
  snapshotAbsPath: string,
  canonicalRoot: string,
  allowedRoots: readonly string[],
  expectedContent: string,
  homeDir?: string,
): void {
  try {
    const safe = resolveSafePath(snapshotAbsPath, canonicalRoot, allowedRoots, homeDir);
    if (safe !== snapshotAbsPath) return;
    const stat = lstatSync(safe, { throwIfNoEntry: false });
    if (!stat?.isFile()) return;
    const bytes = readRegularFile(safe);
    if (!bytes) return;
    const expectedHash = Bun.CryptoHasher.hash("sha256", expectedContent, "hex");
    if (Bun.CryptoHasher.hash("sha256", bytes, "hex") === expectedHash) unlinkSync(safe);
  } catch {
    // Best-effort cleanup of a snapshot whose paired adoption publish did not commit.
  }
}

export type AdoptTodoFileResult =
  | { status: "adopted"; content: string; snapshotPath: string; snapshotCreated: boolean; stamped: number; upgraded: number; deduplicated: number }
  | { status: "unchanged"; content: string | undefined }
  | { status: "skipped"; reason: "open_edit_session" | "uneditable" | "too_large" | "concurrent_edit"; content?: string };

// Silently adopts a writable mapped to-do file on disk, writing a permanent pre-adoption snapshot on first adoption.
export function adoptTodoFile(options: {
  projectRoot: string;
  projectId: string;
  allowedRoots: readonly string[];
  relPath: string;
  absPath: string;
  policy: "pa_folder" | "referenced";
  homeDir?: string;
  hasOpenEditSession?: () => boolean;
  validate?: () => void;
  nextId?: (used: ReadonlySet<string>) => string;
  ownedTokensForNote?: (noteId: number) => readonly string[] | undefined;
  onOwnershipUpdate?: (updates: readonly AdoptionOwnershipUpdate[]) => void;
  existingIds?: ReadonlySet<string>;
}): AdoptTodoFileResult {
  if (options.hasOpenEditSession?.()) {
    return { status: "skipped", reason: "open_edit_session" };
  }
  const syntaxErr = validateRelativeSubpath(options.relPath);
  if (syntaxErr) throw new PathSafetyError(`Invalid todos path: ${syntaxErr}`);
  const canonicalRoot = canonicalizePath(options.projectRoot, options.homeDir);
  const expectedPath = join(canonicalRoot, options.relPath);
  const assertTargetSafe = () => {
    if (inspectPathSegments(canonicalRoot, options.relPath) !== "ok") {
      throw new PathSafetyError("Todos path is a symlink or invalid");
    }
    const safe = resolveSafePath(options.absPath, canonicalRoot, options.allowedRoots, options.homeDir);
    if (safe !== expectedPath || safe !== options.absPath) {
      throw new PathSafetyError("Todos path is redirected or unconfined");
    }
    options.validate?.();
  };
  assertTargetSafe();

  let file: TodosFile | undefined;
  try {
    file = readTodos(options.absPath);
  } catch (error) {
    if (error instanceof TodosTooLargeError) return { status: "skipped", reason: "too_large" };
    throw error;
  }
  if (file === undefined) return { status: "unchanged", content: undefined };
  if (!file.editable) return { status: "skipped", reason: "uneditable", content: file.text };
  const result = adoptTodosText(file.text, {
    nextId: options.nextId,
    ownedTokensForNote: options.ownedTokensForNote,
    existingIds: options.existingIds,
  });
  if (!result.changed) {
    if (result.ownershipUpdates.length > 0) options.onOwnershipUpdate?.(result.ownershipUpdates);
    return { status: "unchanged", content: file.text };
  }
  if (Buffer.byteLength(result.content) > MAX_BYTES || !editableText(result.content)) {
    return { status: "skipped", reason: "too_large", content: file.text };
  }
  const tempName = atomicTempName();
  if (options.policy === "pa_folder") {
    const paDir = ensurePersonalAssistantDir(canonicalRoot, options.projectId, options.allowedRoots, options.homeDir);
    ensureDirGitIgnored(options.absPath, tempName, paDir);
  }
  const snapshot = writePreAdoptionSnapshot(
    canonicalRoot,
    options.projectId,
    options.allowedRoots,
    options.relPath,
    file.text,
    options.homeDir,
  );
  try {
    atomicWrite(options.absPath, result.content, {
      tempName,
      expected: file.text,
      beforeWrite: options.policy === "pa_folder" ? assertGitIgnored : undefined,
      validate: () => {
        if (options.hasOpenEditSession?.()) throw new WriteConflictError("Edit session opened during adoption");
        assertTargetSafe();
        if (options.policy === "pa_folder") assertGitIgnored(options.absPath);
      },
    });
  } catch (error) {
    if (snapshot.created) {
      rollbackPreAdoptionSnapshot(snapshot.absPath, canonicalRoot, options.allowedRoots, file.text, options.homeDir);
    }
    if (error instanceof WriteConflictError) {
      return { status: "skipped", reason: options.hasOpenEditSession?.() ? "open_edit_session" : "concurrent_edit" };
    }
    throw error;
  }
  if (result.ownershipUpdates.length > 0) options.onOwnershipUpdate?.(result.ownershipUpdates);
  return {
    status: "adopted",
    content: result.content,
    snapshotPath: snapshot.path,
    snapshotCreated: snapshot.created,
    stamped: result.stamped,
    upgraded: result.upgraded,
    deduplicated: result.deduplicated,
  };
}
