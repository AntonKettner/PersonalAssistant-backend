import { ensurePersonalAssistantDir, writePreAdoptionSnapshot } from "../core/fileMap";
import { formatPaMarker, generateItemId } from "../core/markers";
import { atomicTempName, atomicWrite, assertGitIgnored, ensureDirGitIgnored, WriteConflictError } from "../core/safety";
import { parseTodoLines } from "./parser";
import { editableText, MAX_BYTES, readTodos } from "./todos";

export type AdoptTodosTextResult = {
  content: string;
  changed: boolean;
  stamped: number;
  upgraded: number;
  deduplicated: number;
};

// Silently stamps unmarked tasks, upgrades legacy pa:n markers, and re-ids duplicate ids; untouched lines stay byte-identical.
export function adoptTodosText(
  source: string,
  options?: { nextId?: (used: ReadonlySet<string>) => string },
): AdoptTodosTextResult {
  if (!source || !editableText(source)) {
    return { content: source, changed: false, stamped: 0, upgraded: 0, deduplicated: 0 };
  }
  const { lines, tasks } = parseTodoLines(source);
  const allIds = new Set<string>();
  for (const task of tasks) {
    if (task.marker?.id) allIds.add(task.marker.id);
  }
  const seenIds = new Set<string>();
  const alloc = options?.nextId ?? generateItemId;
  let stamped = 0;
  let upgraded = 0;
  let deduplicated = 0;

  for (const task of tasks) {
    if (!task.marker) {
      const id = alloc(allIds);
      allIds.add(id);
      seenIds.add(id);
      lines[task.index] = `${task.indent}${task.bullet} [${task.box}] ${task.bodyBeforeMarker.trimEnd()} ${formatPaMarker(id)}${task.ending}`;
      stamped++;
      continue;
    }
    if (task.marker.legacy || task.marker.id === null) {
      const id = alloc(allIds);
      allIds.add(id);
      seenIds.add(id);
      lines[task.index] = `${task.indent}${task.bullet} [${task.box}] ${task.bodyBeforeMarker.trimEnd()} ${formatPaMarker(id, task.marker.noteId)}${task.ending}`;
      upgraded++;
      continue;
    }
    if (seenIds.has(task.marker.id)) {
      const id = alloc(allIds);
      allIds.add(id);
      seenIds.add(id);
      lines[task.index] = `${task.indent}${task.bullet} [${task.box}] ${task.bodyBeforeMarker.trimEnd()} ${formatPaMarker(id, task.marker.noteId)}${task.ending}`;
      deduplicated++;
      continue;
    }
    seenIds.add(task.marker.id);
  }

  const changed = stamped > 0 || upgraded > 0 || deduplicated > 0;
  return { content: changed ? lines.join("") : source, changed, stamped, upgraded, deduplicated };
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
}): AdoptTodoFileResult {
  if (options.hasOpenEditSession?.()) {
    return { status: "skipped", reason: "open_edit_session" };
  }
  const file = readTodos(options.absPath);
  if (file === undefined) return { status: "unchanged", content: undefined };
  if (!file.editable) return { status: "skipped", reason: "uneditable", content: file.text };
  const result = adoptTodosText(file.text, { nextId: options.nextId });
  if (!result.changed) return { status: "unchanged", content: file.text };
  if (Buffer.byteLength(result.content) > MAX_BYTES || !editableText(result.content)) {
    return { status: "skipped", reason: "too_large", content: file.text };
  }
  const snapshot = writePreAdoptionSnapshot(
    options.projectRoot,
    options.projectId,
    options.allowedRoots,
    options.relPath,
    file.text,
    options.homeDir,
  );
  const tempName = atomicTempName();
  if (options.policy === "pa_folder") {
    const paDir = ensurePersonalAssistantDir(options.projectRoot, options.projectId, options.allowedRoots, options.homeDir);
    ensureDirGitIgnored(options.absPath, tempName, paDir);
  }
  try {
    atomicWrite(options.absPath, result.content, {
      tempName,
      expected: file.text,
      beforeWrite: options.policy === "pa_folder" ? assertGitIgnored : undefined,
      validate: () => {
        options.validate?.();
        if (options.policy === "pa_folder") assertGitIgnored(options.absPath);
      },
    });
  } catch (error) {
    if (error instanceof WriteConflictError) {
      return { status: "skipped", reason: "concurrent_edit" };
    }
    throw error;
  }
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
