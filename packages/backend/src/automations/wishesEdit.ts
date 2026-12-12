import { fromMarkdown } from "mdast-util-from-markdown";
import { isPaMarkerComment, parseTrailingMarker, spliceMarkerTokens } from "../core/markers";
import { type ItemCategory } from "@pa/shared";
import { diffSheetItems } from "../core/sheetFile";
import {
  collectHtmlComments,
  inspectWishSubBullets,
  parseWishes,
  type ActiveWishStatus,
  type HtmlCommentSpan,
  type SubBulletInspection,
  type WishStatus,
} from "./wishesMarkdown";

export type EditStatus = ActiveWishStatus;
export type InputEditStatus = EditStatus | "reopened";
export type WishEdit =
  | { type: "set"; line: number; textMd: string; status?: InputEditStatus; text?: string; note?: string | null; snoozedUntil?: string | null; category?: ItemCategory | null }
  | { type: "delete"; line: number; textMd: string }
  | { type: "add"; sectionLine: number | null; status: InputEditStatus; text: string; note?: string | null }
  | { type: "set_sub"; line: number; textMd: string; subLine: number; current: string; text: string }
  | { type: "delete_sub"; line: number; textMd: string; subLine: number; current: string };

export class WishEditError extends Error {
  constructor(readonly code: "stale" | "unsupported") {
    super(code);
  }
}

const normalizeEditStatus = (status: InputEditStatus): EditStatus => (status === "reopened" ? "open" : status);
const MARKERS: Record<EditStatus, string> = { open: "⬜", partly: "🟡", done: "✅", parked: "⏸️" };
const GFM_MARKERS: Record<EditStatus, string> = { open: "[ ]", partly: "[/]", done: "[x]", parked: "[-]" };
// Only plain one-line bullets are edited; anything fancier is left to the file itself.
const BULLET = /^(\s*[-*+] )(?:(\[[ /xX-]\]) |[✅🟡⬜⏸🔁]\uFE0F? ?)?(.*)$/u;
const NOTE_SUB_BULLET = /^([ \t]+[-*+])[ \t]+Note:[ \t]+(.+)$/i;
// Matches the exact legacy reopened-wish grammar on flattened statusText so edits strip stale `🔁` marks cleanly.
const REOPENED_TAIL = /(\s+)(🔁\uFE0F?)$/u;
const REOPENED_MID = /(?<=[.!?;:])(\s+)(🔁\uFE0F?)(?=\s)/gu;

function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new WishEditError("unsupported");
  return value;
}

function oneLineNote(note: string): string {
  const value = note.replace(/\s+/g, " ").trim();
  if (value.includes("<!--")) throw new WishEditError("unsupported");
  return value;
}

const endingOf = (line: string) => /\r?\n$/.exec(line)?.[0] ?? "";
const bodyOf = (line: string) => line.replace(/\r?\n$/, "");

type StatusChar = { ch: string; rawStart: number; rawEnd: number };

const ASCII_PUNCT = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const HTML_ENTITY = /^&(?:#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/;
const entityCache = new Map<string, string>();

function decodeHtmlEntity(raw: string): string {
  const cached = entityCache.get(raw);
  if (cached !== undefined) return cached;
  const tree = fromMarkdown(raw);
  const para = tree.children[0];
  let out = raw;
  if (para?.type === "paragraph") {
    out = para.children.map((c) => ("value" in c && typeof c.value === "string" ? c.value : "")).join("");
  }
  entityCache.set(raw, out);
  return out;
}

// Aligns a decoded Markdown text node's first line to exact 0-based UTF-16 ranges in `rawLine`.
function mapTextNodeChars(decoded: string, rawLine: string, startCol: number, endCol: number): StatusChar[] {
  const rawStart0 = startCol - 1;
  const rawEnd0 = Math.min(rawLine.length, endCol - 1);
  const rawSlice = rawLine.slice(rawStart0, rawEnd0);
  const out: StatusChar[] = [];
  if (rawSlice === decoded) {
    for (let i = 0; i < decoded.length; i++) {
      out.push({ ch: decoded[i]!, rawStart: rawStart0 + i, rawEnd: rawStart0 + i + 1 });
    }
    return out;
  }
  let r = 0;
  let d = 0;
  while (d < decoded.length) {
    // 1. CommonMark ASCII-punctuation backslash escape (e.g. `\\` -> `\`, `\.` -> `.`) before literal equality.
    if (r + 1 < rawSlice.length && rawSlice[r] === "\\" && ASCII_PUNCT.test(rawSlice[r + 1]!) && rawSlice[r + 1] === decoded[d]) {
      out.push({ ch: decoded[d]!, rawStart: rawStart0 + r, rawEnd: rawStart0 + r + 2 });
      r += 2;
      d++;
      continue;
    }
    // 2. Numeric or named HTML character reference (including `#X` and multi-codepoint HTML5 entities) before literal equality.
    if (rawSlice[r] === "&") {
      const entity = HTML_ENTITY.exec(rawSlice.slice(r));
      if (entity) {
        const rawEnt = entity[0];
        const decodedEnt = decodeHtmlEntity(rawEnt);
        if (decodedEnt !== rawEnt && decoded.startsWith(decodedEnt, d)) {
          for (let k = 0; k < decodedEnt.length; k++) {
            out.push({ ch: decoded[d + k]!, rawStart: rawStart0 + r, rawEnd: rawStart0 + r + rawEnt.length });
          }
          r += rawEnt.length;
          d += decodedEnt.length;
          continue;
        }
      }
    }
    // 3. Literal character match.
    if (r < rawSlice.length && rawSlice[r] === decoded[d]) {
      out.push({ ch: decoded[d]!, rawStart: rawStart0 + r, rawEnd: rawStart0 + r + 1 });
      r++;
      d++;
      continue;
    }
    out.push({ ch: decoded[d]!, rawStart: -1, rawEnd: -1 });
    d++;
  }
  return out;
}

type EmphasisSpan = { start: number; end: number; delimLen: number };

// Line range [start, end), first-block end line, direct Note line, sub-bullet map, HTML comment spans, statusText char map, and AST emphasis spans.
function itemMeta(markdown: string, line: number, rawLine?: string): {
  range: [number, number];
  firstBlockEndLine: number;
  noteLine: number | null;
  subBullets: Map<number, SubBulletInspection>;
  directSubHtmlSpans: Map<number, HtmlCommentSpan[]>;
  htmlEndCols: { endCol: number; value: string }[];
  statusChars: StatusChar[];
  emphasisSpans: EmphasisSpan[];
} | null {
  const sourceText = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const splitLines = sourceText.split(/\r?\n/);
  const lineText = rawLine ?? (splitLines[line - 1] ?? "");
  for (const block of fromMarkdown(sourceText).children) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      if (item.position?.start.line !== line) continue;
      const htmlEndCols: { endCol: number; value: string }[] = [];
      const statusChars: StatusChar[] = [];
      const emphasisSpans: EmphasisSpan[] = [];
      let stopped = false;
      const first = item.children[0];
      const firstBlockEndLine = first?.position?.end?.line ?? line;
      const childBlocks = item.children.slice(1);
      const { subBullets } = inspectWishSubBullets(childBlocks, splitLines);
      const directSubHtmlSpans = new Map<number, HtmlCommentSpan[]>();
      let noteLine: number | null = null;
      for (const child of childBlocks) {
        if (child.type !== "list") continue;
        for (const sub of child.children) {
          const sLine = sub.position?.start.line;
          const eLine = sub.position?.end.line;
          const subFirst = sub.children[0];
          if (sLine === undefined || eLine !== sLine || sub.children.length !== 1 || subFirst?.type !== "paragraph") {
            continue;
          }
          if (!child.ordered && subFirst.position?.start.line === sLine && subFirst.position?.end.line === sLine) {
            const spans: HtmlCommentSpan[] = [];
            collectHtmlComments(subFirst.children, spans);
            directSubHtmlSpans.set(sLine, spans);
          }
          if (noteLine === null) {
            const rawSub = splitLines[sLine - 1] ?? "";
            if (NOTE_SUB_BULLET.exec(rawSub)?.[2]?.trim()) {
              noteLine = sLine;
            }
          }
        }
      }
      const collect = (nodes: unknown[], inStatus: boolean) => {
        for (const raw of nodes) {
          const node = raw as {
            type?: string;
            value?: string;
            position?: { start?: { line?: number; column?: number }; end?: { line?: number; column?: number } };
            children?: unknown[];
          };
          if (node.type === "html" && node.value && node.position?.start?.line === line && node.position?.end?.column !== undefined) {
            htmlEndCols.push({ endCol: node.position.end.column, value: node.value });
            if (inStatus && !stopped && !isPaMarkerComment(node.value)) {
              statusChars.push({ ch: "\uFFFC", rawStart: -1, rawEnd: -1 });
              if (node.position.end.line !== line) stopped = true;
            }
          } else if (node.type === "emphasis" || node.type === "strong") {
            if (
              node.position?.start?.line === line &&
              node.position?.end?.line === line &&
              node.position.start.column !== undefined &&
              node.position.end.column !== undefined
            ) {
              emphasisSpans.push({
                start: node.position.start.column - 1,
                end: node.position.end.column - 1,
                delimLen: node.type === "strong" ? 2 : 1,
              });
            }
            if (node.children) collect(node.children, inStatus);
          } else if (node.type === "break") {
            if (inStatus) stopped = true;
          } else if (node.type === "text" && node.value !== undefined) {
            if (inStatus && !stopped && node.position?.start?.line === line && node.position.start.column !== undefined) {
              const nlIdx = node.value.indexOf("\n");
              const firstPart = nlIdx >= 0 ? node.value.slice(0, nlIdx) : node.value;
              const endCol = node.position.end?.line === line && node.position.end.column !== undefined
                ? node.position.end.column
                : lineText.length + 1;
              statusChars.push(...mapTextNodeChars(firstPart, lineText, node.position.start.column, endCol));
              if (nlIdx >= 0 || node.position.end?.line !== line) stopped = true;
            }
          } else {
            if (inStatus && !stopped) {
              statusChars.push({ ch: "\uFFFC", rawStart: -1, rawEnd: -1 });
              if (node.position && node.position.start?.line !== node.position.end?.line) stopped = true;
            }
            if (node.children) collect(node.children, false);
          }
        }
      };
      if (first?.type === "paragraph") collect(first.children, true);
      return { range: [line - 1, item.position.end.line], firstBlockEndLine, noteLine, subBullets, directSubHtmlSpans, htmlEndCols, statusChars, emphasisSpans };
    }
  }
  return null;
}

// Removes legacy reopened `🔁` marks from `bodyBeforeMarker` using the exact AST `statusText` grammar.
function stripReopenedOnce(
  bodyBeforeMarker: string,
  restStartIdx: number,
  statusChars: readonly StatusChar[],
  emphasisSpans: readonly EmphasisSpan[],
): string {
  // Trim leading/trailing whitespace on statusChars to match `statusText(nodes).split("\n", 1)[0].trim()`.
  let lo = 0;
  let hi = statusChars.length;
  while (lo < hi && /\s/.test(statusChars[lo]!.ch)) lo++;
  while (hi > lo && /\s/.test(statusChars[hi - 1]!.ch)) hi--;
  const trimmed = statusChars.slice(lo, hi);
  const flat = trimmed.map((c) => c.ch).join("");
  const spansToDelete: [number, number][] = [];
  const collectMatch = (index: number, wsLen: number, markLen: number) => {
    const markChars = trimmed.slice(index + wsLen, index + wsLen + markLen).filter((c) => c.rawStart >= 0);
    if (markChars.length === 0) return;
    let delStart = Math.min(...markChars.map((c) => c.rawStart));
    let delEnd = Math.max(...markChars.map((c) => c.rawEnd));
    // Walk backwards through wsChars contiguously from delStart so non-contiguous whitespace across `**` never slices delimiters.
    const wsChars = trimmed.slice(index, index + wsLen).filter((c) => c.rawStart >= 0);
    let cursor = delStart;
    for (let i = wsChars.length - 1; i >= 0; i--) {
      const c = wsChars[i]!;
      if (c.rawEnd === cursor) {
        cursor = c.rawStart;
      } else if (c.rawEnd < cursor) {
        break;
      }
    }
    delStart = cursor;
    if (emphasisSpans.some((s) => s.start + s.delimLen === delStart)) {
      // Mark sits immediately after an emphasis opener (e.g. `**🔁 still**` or `**&nbsp;🔁 still**`): trim whitespace after it.
      while (delEnd - restStartIdx < bodyBeforeMarker.length && /\s/.test(bodyBeforeMarker[delEnd - restStartIdx]!)) {
        delEnd++;
      }
    }
    const relStart = delStart - restStartIdx;
    const relEnd = delEnd - restStartIdx;
    if (relStart >= 0 && relEnd <= bodyBeforeMarker.length && relStart < relEnd) {
      spansToDelete.push([relStart, relEnd]);
    }
  };
  for (const m of flat.matchAll(REOPENED_MID)) {
    if (m.index !== undefined) collectMatch(m.index, m[1]!.length, m[2]!.length);
  }
  const tail = REOPENED_TAIL.exec(flat);
  if (tail && tail.index !== undefined) {
    collectMatch(tail.index, tail[1]!.length, tail[2]!.length);
  }
  if (spansToDelete.length === 0) return bodyBeforeMarker;
  // Sort ascending and merge overlapping/adjacent intervals so adjacent marks inside emphasis never slice delimiters.
  spansToDelete.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of spansToDelete) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  // Remove only the rightmost merged span per pass so stripReopenedByStatusChars re-parses fresh AST coordinates.
  const [start, end] = merged.at(-1)!;
  let loIdx = start;
  let hiIdx = end;
  let peeledAny = false;
  // Peel only surrounding emphasis/strong pairs that correspond to an actual AST node (never two openers).
  let peeled = true;
  while (peeled) {
    peeled = false;
    for (const n of [2, 1]) {
      const origLo = loIdx - n + restStartIdx;
      const origHi = hiIdx + n + restStartIdx;
      if (loIdx >= n && emphasisSpans.some((s) => s.start === origLo && s.end === origHi && s.delimLen === n)) {
        loIdx -= n;
        hiIdx += n;
        peeled = true;
        peeledAny = true;
        break;
      }
    }
  }
  if (peeledAny) {
    const beforeTrim = loIdx;
    while (loIdx > 0 && /\s/.test(bodyBeforeMarker[loIdx - 1]!)) loIdx--;
    // If peeling left us right after an outer emphasis opener (`***🔁* still broken**`), trim space after `hiIdx`.
    if (loIdx === beforeTrim && loIdx > 0 && (bodyBeforeMarker[loIdx - 1] === "*" || bodyBeforeMarker[loIdx - 1] === "_")) {
      while (hiIdx < bodyBeforeMarker.length && /\s/.test(bodyBeforeMarker[hiIdx]!)) hiIdx++;
    }
  }
  return `${bodyBeforeMarker.slice(0, loIdx)}${bodyBeforeMarker.slice(hiIdx)}`;
}

function stripReopenedByStatusChars(
  bodyBeforeMarker: string,
  restStartIdx: number,
  initialStatusChars: readonly StatusChar[],
  initialEmphasisSpans: readonly EmphasisSpan[],
  statusPrefixForReprobe: string,
  continuationLines = "",
): string {
  let current = stripReopenedOnce(bodyBeforeMarker, restStartIdx, initialStatusChars, initialEmphasisSpans);
  if (current === bodyBeforeMarker) return current;
  // Re-parse AST on each pass so nested/repeated `🔁` marks always see exact updated coordinates.
  for (let pass = 0; pass < 50; pass++) {
    const probeLine = `- ${statusPrefixForReprobe}${current}`;
    const nextMeta = itemMeta(`${probeLine}\n${continuationLines}`, 1, probeLine);
    const next = stripReopenedOnce(current, 2 + statusPrefixForReprobe.length, nextMeta?.statusChars ?? [], nextMeta?.emphasisSpans ?? []);
    if (next === current || next.length >= current.length) break;
    current = next;
  }
  return current;
}

function findWish(markdown: string, line: number, textMd: string) {
  const wish = parseWishes(markdown).sections.flatMap((section) => section.wishes).find((item) => item.line === line);
  if (!wish || wish.textMd !== textMd) throw new WishEditError("stale");
  return wish;
}

// A snooze or category rewrites only its token in the headline's own AST-authenticated marker naming the wish, and stands alone.
function markerTokenWishLine(
  lines: string[],
  edit: Extract<WishEdit, { type: "set" }>,
  markerId: string | undefined,
  htmlEndCols: readonly { endCol: number; value: string }[],
): string {
  if (edit.status !== undefined || edit.text !== undefined || edit.note !== undefined || !markerId) throw new WishEditError("unsupported");
  const original = lines[edit.line - 1] ?? "";
  const body = bodyOf(original);
  const marker = parseTrailingMarker(body.replace(/^\uFEFF/, "")).marker;
  if (marker?.id !== markerId || !/^<!-- pa .* -->$/.test(marker.raw)) throw new WishEditError("unsupported");
  const at = body.lastIndexOf(marker.raw);
  const endCol = at + marker.raw.length + 1 - (body.startsWith("\uFEFF") ? 1 : 0);
  if (!htmlEndCols.some((span) => span.value === marker.raw && span.endCol === endCol)) throw new WishEditError("unsupported");
  const next = spliceMarkerTokens(marker.raw, edit);
  lines[edit.line - 1] = `${body.slice(0, at)}${next}${body.slice(at + marker.raw.length)}${endingOf(original)}`;
  return lines.join("");
}

function applyOne(markdown: string, edit: WishEdit): string {
  const hadBom = markdown.startsWith("\uFEFF");
  const lines = markdown ? markdown.split(/(?<=\n)/) : [];
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const restoreBom = (text: string) => (hadBom && text && !text.startsWith("\uFEFF") ? `\uFEFF${text}` : text);
  if (edit.type === "add") {
    const model = parseWishes(markdown);
    const status = normalizeEditStatus(edit.status);
    const text = `${MARKERS[status]} ${oneLine(edit.text)}`;
    const noteText = typeof edit.note === "string" ? oneLineNote(edit.note) : "";
    // With no section named, a new wish goes to the last section of its own, never into "Waiting on the user".
    const section = edit.sectionLine === null
      ? model.sections.findLast((item) => !item.wishes.some((wish) => wish.waitingOnUser))
      : model.sections.find((item) => item.id === `section-${edit.sectionLine}`);
    const last = section?.wishes.at(-1);
    if (edit.sectionLine !== null && !last) throw new WishEditError("stale");
    if (!last) {
      const noteBlock = noteText ? `  - Note: ${noteText}${newline}` : "";
      // A list with only "Waiting on the user" gets its own section placed before it, so the wish isn't nested under it.
      const waiting = model.sections.find((item) => item.wishes.some((wish) => wish.waitingOnUser));
      const at = waiting ? Number(waiting.id.replace("section-", "")) - 1 : -1;
      if (at >= 0 && /^#{1,6}\s/.test(bodyOf(lines[at] ?? "").replace(/^\uFEFF/, ""))) {
        if (at === 0 && lines[0]?.startsWith("\uFEFF")) lines[0] = lines[0].slice(1);
        const inserted = [`## Wishes${newline}`, newline, `- ${text}${newline}`];
        if (noteBlock) inserted.push(noteBlock);
        inserted.push(newline);
        lines.splice(at, 0, ...inserted);
        return restoreBom(lines.join(""));
      }
      const body = markdown.replace(/(?:\r?\n)*$/, "");
      return `${body}${body ? `${newline}${newline}` : ""}## Wishes${newline}${newline}- ${text}${newline}${noteBlock}`;
    }
    const meta = itemMeta(markdown, last.line);
    const prefix = BULLET.exec(bodyOf(lines[last.line - 1] ?? "").replace(/^\uFEFF/, ""))?.[1];
    if (!meta || !prefix) throw new WishEditError("unsupported");
    const indent = /^(\s*)/.exec(prefix)?.[1] ?? "";
    const { range } = meta;
    const prevIndex = range[1] - 1;
    const insertedLines = noteText ? [`${prefix}${text}`, `${indent}  - Note: ${noteText}`] : [`${prefix}${text}`];
    if (prevIndex >= 0 && prevIndex < lines.length && !endingOf(lines[prevIndex] ?? "")) {
      lines[prevIndex] = `${lines[prevIndex]}${newline}`;
      lines.splice(range[1], 0, ...insertedLines.map((l, idx) => (idx < insertedLines.length - 1 ? `${l}${newline}` : l)));
    } else {
      lines.splice(range[1], 0, ...insertedLines.map((l) => `${l}${newline}`));
    }
    return lines.join("");
  }
  const wish = findWish(markdown, edit.line, edit.textMd);
  const original = lines[edit.line - 1] ?? "";
  const lineBom = edit.line === 1 && original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rawLineBody = bodyOf(lineBom ? original.slice(1) : original);
  const meta = itemMeta(markdown, edit.line, rawLineBody);
  if (edit.type === "set" && (edit.snoozedUntil !== undefined || edit.category !== undefined)) {
    return restoreBom(markerTokenWishLine(lines, edit, wish.markerId, meta?.htmlEndCols ?? []));
  }
  if (edit.type === "set_sub" || edit.type === "delete_sub") {
    if (!meta) throw new WishEditError("unsupported");
    const { range, subBullets } = meta;
    if (edit.subLine <= edit.line || edit.subLine > range[1]) throw new WishEditError("stale");
    const target = subBullets.get(edit.subLine);
    if (!target) {
      const rawSub = bodyOf(lines[edit.subLine - 1] ?? "");
      throw new WishEditError(/^\s*$/.test(rawSub) ? "stale" : "unsupported");
    }
    if (target.status === "unsupported") throw new WishEditError("unsupported");
    if (target.item.text !== edit.current) throw new WishEditError("stale");
    if (edit.type === "delete_sub") {
      lines.splice(edit.subLine - 1, 1);
      return restoreBom(lines.join(""));
    }
    const nextText = oneLine(edit.text);
    const subOriginal = lines[edit.subLine - 1] ?? "";
    const subEnding = endingOf(subOriginal);
    const { prefix, parsed } = target.item;
    const marker = parsed.marker ? `${parsed.leadingSpaces}${parsed.marker.raw}` : "";
    const nextSubBody = `${prefix}${nextText}${marker}`;
    lines[edit.subLine - 1] = `${nextSubBody}${subEnding}`;
    const out = lines.join("");
    const afterMeta = itemMeta(out, edit.line);
    const afterEntry = afterMeta?.subBullets.get(edit.subLine);
    const afterSpans = afterMeta?.directSubHtmlSpans.get(edit.subLine);
    if (afterEntry?.status !== "editable" || !afterSpans) throw new WishEditError("unsupported");
    if (parsed.marker) {
      const markerIdx = nextSubBody.lastIndexOf(parsed.marker.raw);
      const expectedEndCol = markerIdx >= 0 ? markerIdx + parsed.marker.raw.length + 1 : -1;
      const stillHtml = afterSpans.some(
        (span) => span.line === edit.subLine && span.value === parsed.marker!.raw && span.endCol === expectedEndCol,
      );
      if (!stillHtml) throw new WishEditError("unsupported");
    }
    return out;
  }
  const match = BULLET.exec(rawLineBody);
  if (!meta || !match) throw new WishEditError("unsupported");
  const { range, firstBlockEndLine, noteLine, htmlEndCols, statusChars, emphasisSpans } = meta;
  if (edit.type === "delete") {
    lines.splice(range[0], range[1] - range[0]);
    return restoreBom(lines.join(""));
  }

  const [, prefix = "- ", gfmBox, rest = ""] = match;
  const wishIndent = /^(\s*)/.exec(prefix)?.[1] ?? "";
  const headlineChanged = edit.status !== undefined || edit.text !== undefined;
  let parsedMarkerRaw: string | null = null;
  let nextLineBody = rawLineBody;

  if (headlineChanged) {
    if (/^(\*{1,2}|_{1,2})[✅🟡⬜⏸🔁]/u.test(rest)) throw new WishEditError("unsupported");
    let parsed = parseTrailingMarker(rest);
    // Authenticate any trailing marker against the CommonMark HTML AST span so code-span text is never touched.
    if (parsed.marker) {
      const markerIdx = rawLineBody.lastIndexOf(parsed.marker.raw);
      const expectedEndCol = markerIdx >= 0 ? markerIdx + parsed.marker.raw.length + 1 : -1;
      const authenticated = htmlEndCols.some((span) => span.value === parsed.marker!.raw && span.endCol === expectedEndCol);
      if (!authenticated) {
        parsed = { text: rest.trim(), bodyBeforeMarker: rest, marker: null, leadingSpaces: "", trailingSpaces: "", markerSuffix: "" };
      }
    }
    parsedMarkerRaw = parsed.marker?.raw ?? null;
    const marker = parsed.marker ? (edit.text === undefined ? parsed.markerSuffix : `${parsed.leadingSpaces}${parsed.marker.raw}`) : "";
    // The text field shows the wish's first paragraph, so only a one-line paragraph is rewritten.
    if (edit.text !== undefined && parsed.text !== edit.textMd.trim()) throw new WishEditError("unsupported");
    const status: WishStatus = edit.status !== undefined ? normalizeEditStatus(edit.status) : wish.status;
    const markerToken = status === "none" ? "" : gfmBox ? GFM_MARKERS[status] : MARKERS[status];
    const statusPrefix = status === "none" ? "" : `${markerToken} `;
    const restStartIdx = rawLineBody.length - rest.length;
    const continuationLines = range[1] > edit.line ? lines.slice(edit.line, range[1]).join("") : "";
    let body: string;
    if (edit.text === undefined) {
      body = edit.status
        ? stripReopenedByStatusChars(parsed.bodyBeforeMarker, restStartIdx, statusChars, emphasisSpans, statusPrefix, continuationLines)
        : parsed.bodyBeforeMarker;
    } else {
      const nextOneLine = oneLine(edit.text);
      const probeLine = `- ${statusPrefix}${nextOneLine}`;
      const nextMeta = itemMeta(`${probeLine}\n`, 1, probeLine);
      body = stripReopenedByStatusChars(nextOneLine, 2 + statusPrefix.length, nextMeta?.statusChars ?? [], nextMeta?.emphasisSpans ?? [], statusPrefix);
    }
    const ending = endingOf(original);
    nextLineBody = status === "none" ? `${prefix}${body}${marker}` : `${prefix}${markerToken} ${body}${marker}`;
    lines[edit.line - 1] = `${lineBom}${nextLineBody}${ending}`;
  }

  if (edit.note !== undefined) {
    const nextNote = edit.note === null ? "" : oneLineNote(edit.note);
    if (nextNote === "") {
      if (noteLine !== null) {
        lines.splice(noteLine - 1, 1);
      }
    } else if (noteLine !== null) {
      const prevLine = lines[noteLine - 1] ?? "";
      const prevEnding = endingOf(prevLine);
      const noteMatch = NOTE_SUB_BULLET.exec(bodyOf(prevLine));
      const notePrefix = noteMatch?.[1] ?? `${wishIndent}  -`;
      lines[noteLine - 1] = `${notePrefix} Note: ${nextNote}${prevEnding}`;
    } else {
      const insertAt = firstBlockEndLine;
      const prevIdx = insertAt - 1;
      const noteLineText = `${wishIndent}  - Note: ${nextNote}`;
      if (prevIdx >= 0 && prevIdx < lines.length && !endingOf(lines[prevIdx] ?? "")) {
        lines[prevIdx] = `${lines[prevIdx]}${newline}`;
        lines.splice(insertAt, 0, noteLineText);
      } else {
        lines.splice(insertAt, 0, `${noteLineText}${newline}`);
      }
    }
  }

  const out = lines.join("");
  // Reject edits that cause an existing PA marker to be swallowed into HTML/code syntax.
  if (headlineChanged && parsedMarkerRaw) {
    const afterMeta = itemMeta(out, edit.line, nextLineBody);
    const markerIdx = nextLineBody.lastIndexOf(parsedMarkerRaw);
    const expectedEndCol = markerIdx >= 0 ? markerIdx + parsedMarkerRaw.length + 1 : -1;
    const stillHtml = afterMeta?.htmlEndCols.some((span) => span.value === parsedMarkerRaw && span.endCol === expectedEndCol) ?? false;
    if (!stillHtml) throw new WishEditError("unsupported");
  }
  return out;
}

// An edit names its wish by line and current text; the caller also checks the file revision it was made against.
export const applyWishEdit = applyOne;

type WishRow = { id: string | null; text: string; status: WishStatus };

// Wishes of a file as diff rows, keyed by the parser's raw marker id so copied ids stay visible to the diff.
const wishRows = (markdown: string): WishRow[] =>
  parseWishes(markdown).sections.flatMap((section) => section.wishes).map((wish) => ({ id: wish.markerId ?? null, text: wish.textMd, status: wish.status }));

// What a whole-file write did to each wish, for the activity log.
export const wishFileChanges = (before: string, after: string) => diffSheetItems(wishRows(before), wishRows(after));
