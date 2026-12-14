import { lstatSync } from "node:fs";
import { join } from "node:path";
import { validateRelativeSubpath } from "@pa/shared";
import { canonicalizePath } from "@pa/shared/paths";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ensurePersonalAssistantDir, inspectPathSegments, writePreAdoptionSnapshot } from "../core/fileMap";
import { formatPaMarker, generateItemId, parseTrailingMarker } from "../core/markers";
import {
  atomicTempName,
  atomicWrite,
  assertGitIgnored,
  ensureDirGitIgnored,
  PathSafetyError,
  readText,
  resolveSafePath,
  WriteConflictError,
} from "../core/safety";
import { rollbackPreAdoptionSnapshot, type IndexedOwnerMatch } from "../todos/adopt";
import { splitLinesPreservingEndings } from "../todos/parser";
import { editableText, MAX_BYTES } from "../todos/todos";
import { parseWishes } from "./wishesMarkdown";

export type AdoptWishesTextResult = {
  content: string;
  changed: boolean;
  stamped: number;
  deduplicated: number;
};

const BULLET = /^(\s*[-*+] )(.*)$/;
const endingOf = (line: string) => /\r?\n$/.exec(line)?.[0] ?? "";
const bodyOf = (line: string) => line.replace(/\r?\n$/, "");

type HtmlSpan = { line: number; endCol: number; value: string };

function collectHtmlSpans(source: string): Map<number, HtmlSpan[]> {
  const byLine = new Map<number, HtmlSpan[]>();
  const sourceText = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const walk = (nodes: unknown[]) => {
    for (const raw of nodes) {
      const node = raw as {
        type?: string;
        value?: string;
        position?: { start?: { line?: number }; end?: { column?: number } };
        children?: unknown[];
      };
      if (node.type === "html" && node.value && node.position?.start?.line !== undefined && node.position?.end?.column !== undefined) {
        const line = node.position.start.line;
        const list = byLine.get(line) ?? [];
        list.push({ line, endCol: node.position.end.column, value: node.value });
        byLine.set(line, list);
      }
      if (node.children) walk(node.children);
    }
  };
  walk(fromMarkdown(sourceText).children);
  return byLine;
}

function isAuthenticatedMarker(rawLineBody: string, markerRaw: string, spans: readonly HtmlSpan[] | undefined): boolean {
  if (!spans || spans.length === 0) return false;
  const idx = rawLineBody.lastIndexOf(markerRaw);
  if (idx < 0) return false;
  const expectedEndCol = idx + markerRaw.length + 1;
  return spans.some((s) => s.value === markerRaw && s.endCol === expectedEndCol);
}

// Silently stamps unmarked bullet wishes with PA IDs and rekeys duplicates; untouched lines stay byte-identical.
export function adoptWishesText(
  source: string,
  options?: {
    nextId?: (used: ReadonlySet<string>) => string;
    existingIds?: ReadonlySet<string>;
    otherFileIds?: ReadonlySet<string>;
    isIndexedOwner?: (id: string, text: string) => IndexedOwnerMatch;
  },
): AdoptWishesTextResult {
  if (!source || !editableText(source)) {
    return { content: source, changed: false, stamped: 0, deduplicated: 0 };
  }
  const lines = splitLinesPreservingEndings(source);
  const model = parseWishes(source);
  const htmlByLine = collectHtmlSpans(source);
  const allWishes = model.sections.flatMap((section) => section.wishes);

  type Candidate = {
    line: number;
    index: number;
    bom: string;
    rawBody: string;
    ending: string;
    textMd: string;
    status: string;
    markerId: string | null;
    markerNoteId: number | null;
    markerWishIds: string[];
    markerWishCoverage: "full" | "partial";
    markerExtraTokens: readonly string[];
    bodyBeforeMarker: string;
    leadingSpaces: string;
    trailingSpaces: string;
  };

  const candidates: Candidate[] = [];
  const allIds = new Set<string>([...(options?.existingIds ?? []), ...(options?.otherFileIds ?? [])]);
  const byId = new Map<string, Candidate[]>();

  for (const wish of allWishes) {
    const idx = wish.line - 1;
    const rawLine = lines[idx];
    if (rawLine === undefined) continue;
    const bom = idx === 0 && rawLine.startsWith("\uFEFF") ? "\uFEFF" : "";
    const withoutBom = bom ? rawLine.slice(1) : rawLine;
    const ending = endingOf(withoutBom);
    const rawBody = bodyOf(withoutBom);
    if (!BULLET.test(rawBody)) continue;

    const parsed = parseTrailingMarker(rawBody);
    const authed = parsed.marker && isAuthenticatedMarker(rawBody, parsed.marker.raw, htmlByLine.get(wish.line));
    const markerId = authed && parsed.marker?.id ? parsed.marker.id : null;
    // A marker the parser found off the headline (e.g. after a hard break) already identifies the wish; leave it alone.
    if (!markerId && wish.markerId) {
      allIds.add(wish.markerId);
      continue;
    }
    const markerNoteId = authed ? (parsed.marker?.noteId ?? null) : null;
    const candidate: Candidate = {
      line: wish.line,
      index: idx,
      bom,
      rawBody,
      ending,
      textMd: wish.textMd,
      status: wish.status,
      markerId,
      markerNoteId,
      markerWishIds: authed && parsed.marker ? parsed.marker.wishIds : [],
      markerWishCoverage: authed && parsed.marker ? parsed.marker.wishCoverage : "full",
      markerExtraTokens: authed && parsed.marker ? parsed.marker.extraTokens : [],
      bodyBeforeMarker: authed ? parsed.bodyBeforeMarker : rawBody,
      leadingSpaces: authed ? parsed.leadingSpaces : "",
      trailingSpaces: authed ? parsed.trailingSpaces : "",
    };
    candidates.push(candidate);
    if (markerId) {
      allIds.add(markerId);
      const group = byId.get(markerId) ?? [];
      group.push(candidate);
      byId.set(markerId, group);
    }
  }

  const reservedIndexById = new Map<string, number>();
  const rekeyAllIds = new Set<string>();
  if (options?.isIndexedOwner) {
    for (const [id, group] of byId) {
      if (group.length < 2) {
        const only = group[0]!;
        if (options.isIndexedOwner(id, only.textMd) === "other_file") rekeyAllIds.add(id);
        continue;
      }
      const statuses = group.map((c) => ({ c, match: options.isIndexedOwner!(id, c.textMd) }));
      const owners = statuses.filter((s) => s.match === "owner");
      const anyIndexed = statuses.some((s) => s.match !== "unknown");
      if (owners.length === 1) {
        reservedIndexById.set(id, owners[0]!.c.index);
      } else if (anyIndexed) {
        rekeyAllIds.add(id);
      }
    }
  }

  const seenIds = new Set<string>(options?.otherFileIds);
  const alloc = options?.nextId ?? generateItemId;
  let stamped = 0;
  let deduplicated = 0;

  const pendingStamps: { candidate: Candidate; id: string; prevLine: string }[] = [];

  for (const c of candidates) {
    if (!c.markerId) {
      const id = alloc(allIds);
      const markerRaw = formatPaMarker(id);
      const trimmedRight = c.rawBody.replace(/[ \t]+$/, "");
      const trailingWs = c.rawBody.slice(trimmedRight.length);
      const nextBody = `${trimmedRight} ${markerRaw}${trailingWs}`;
      const prevLine = lines[c.index]!;
      lines[c.index] = `${c.bom}${nextBody}${c.ending}`;
      pendingStamps.push({ candidate: c, id, prevLine });
      allIds.add(id);
      seenIds.add(id);
      stamped++;
      continue;
    }

    const reserved = reservedIndexById.get(c.markerId);
    if (rekeyAllIds.has(c.markerId) || seenIds.has(c.markerId) || (reserved !== undefined && reserved !== c.index)) {
      const id = alloc(allIds);
      const markerRaw = formatPaMarker(id, {
        noteId: c.markerNoteId,
        wishIds: c.markerWishIds,
        wishCoverage: c.markerWishCoverage,
        extraTokens: c.markerExtraTokens,
      });
      lines[c.index] = `${c.bom}${c.bodyBeforeMarker}${c.leadingSpaces}${markerRaw}${c.trailingSpaces}${c.ending}`;
      allIds.add(id);
      seenIds.add(id);
      deduplicated++;
      continue;
    }
    seenIds.add(c.markerId);
  }

  // Verify all stamped markers in one AST pass; revert only lines whose parsed ID, status, or text drifted.
  if (pendingStamps.length > 0) {
    const afterByLine = new Map(
      parseWishes(lines.join("")).sections.flatMap((s) => s.wishes).map((w) => [w.line, w]),
    );
    for (const stamp of pendingStamps) {
      const afterWish = afterByLine.get(stamp.candidate.line);
      if (
        !afterWish ||
        afterWish.id !== stamp.id ||
        afterWish.status !== stamp.candidate.status ||
        afterWish.textMd !== stamp.candidate.textMd
      ) {
        lines[stamp.candidate.index] = stamp.prevLine;
        stamped--;
      }
    }
  }

  const changed = stamped > 0 || deduplicated > 0;
  return { content: changed ? lines.join("") : source, changed, stamped, deduplicated };
}

export type AdoptWishFileResult =
  | { status: "adopted"; content: string; snapshotPath: string; snapshotCreated: boolean; stamped: number; deduplicated: number }
  | { status: "unchanged"; content: string | undefined }
  | { status: "skipped"; reason: "open_edit_session" | "uneditable" | "too_large" | "concurrent_edit"; content?: string };

// Silently adopts a writable mapped wishes file on disk, writing a permanent pre-adoption snapshot on first adoption.
export function adoptWishFile(options: {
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
  existingIds?: ReadonlySet<string>;
  otherFileIds?: ReadonlySet<string>;
  isIndexedOwner?: (id: string, text: string) => IndexedOwnerMatch;
}): AdoptWishFileResult {
  if (options.hasOpenEditSession?.()) {
    return { status: "skipped", reason: "open_edit_session" };
  }
  const syntaxErr = validateRelativeSubpath(options.relPath);
  if (syntaxErr) throw new PathSafetyError(`Invalid wishes path: ${syntaxErr}`);
  const canonicalRoot = canonicalizePath(options.projectRoot, options.homeDir);
  const expectedPath = join(canonicalRoot, options.relPath);
  const assertTargetSafe = () => {
    if (inspectPathSegments(canonicalRoot, options.relPath) !== "ok") {
      throw new PathSafetyError("Wishes path is a symlink or invalid");
    }
    const safe = resolveSafePath(options.absPath, canonicalRoot, options.allowedRoots, options.homeDir);
    if (safe !== expectedPath || safe !== options.absPath) {
      throw new PathSafetyError("Wishes path is redirected or unconfined");
    }
    options.validate?.();
  };
  assertTargetSafe();

  const stat = lstatSync(options.absPath, { throwIfNoEntry: false });
  if (!stat) return { status: "unchanged", content: undefined };
  if (!stat.isFile()) return { status: "skipped", reason: "uneditable" };
  if (stat.size > MAX_BYTES) return { status: "skipped", reason: "too_large" };

  const text = readText(options.absPath);
  if (text === undefined) return { status: "unchanged", content: undefined };
  if (!editableText(text)) return { status: "skipped", reason: "uneditable", content: text };

  const result = adoptWishesText(text, {
    nextId: options.nextId,
    existingIds: options.existingIds,
    otherFileIds: options.otherFileIds,
    isIndexedOwner: options.isIndexedOwner,
  });
  if (!result.changed) return { status: "unchanged", content: text };
  if (Buffer.byteLength(result.content) > MAX_BYTES || !editableText(result.content)) {
    return { status: "skipped", reason: "too_large", content: text };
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
    text,
    options.homeDir,
  );
  try {
    atomicWrite(options.absPath, result.content, {
      tempName,
      expected: text,
      beforeWrite: options.policy === "pa_folder" ? assertGitIgnored : undefined,
      validate: () => {
        if (options.hasOpenEditSession?.()) throw new WriteConflictError("Edit session opened during adoption");
        assertTargetSafe();
        if (options.policy === "pa_folder") assertGitIgnored(options.absPath);
      },
    });
  } catch (error) {
    if (snapshot.created) {
      rollbackPreAdoptionSnapshot(snapshot.absPath, canonicalRoot, options.allowedRoots, text, options.homeDir);
    }
    if (error instanceof WriteConflictError) {
      return { status: "skipped", reason: options.hasOpenEditSession?.() ? "open_edit_session" : "concurrent_edit" };
    }
    throw error;
  }
  return {
    status: "adopted",
    content: result.content,
    snapshotPath: snapshot.path,
    snapshotCreated: snapshot.created,
    stamped: result.stamped,
    deduplicated: result.deduplicated,
  };
}
