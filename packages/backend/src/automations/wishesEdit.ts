import { fromMarkdown } from "mdast-util-from-markdown";
import { isPaMarkerComment, parseTrailingMarker } from "../core/markers";
import { parseWishes, type WishStatus } from "./wishesMarkdown";

export type EditStatus = Exclude<WishStatus, "none">;
export type WishEdit =
  | { type: "set"; line: number; textMd: string; status?: EditStatus; text?: string }
  | { type: "delete"; line: number; textMd: string }
  | { type: "add"; sectionLine: number | null; status: EditStatus; text: string };

export class WishEditError extends Error {
  constructor(readonly code: "stale" | "unsupported") {
    super(code);
  }
}

const MARKERS: Record<EditStatus, string> = { open: "⬜", partly: "🟡", done: "✅", reopened: "🔁" };
// Only plain one-line bullets are edited; anything fancier is left to the file itself.
const BULLET = /^(\s*[-*+] )(?:[✅🟡⬜🔁]️? ?)?(.*)$/u;
// Matches the exact reopened-wish grammar from wishesMarkdown.ts on flattened statusText.
const REOPENED_TAIL = /(\s+)(🔁\uFE0F?)$/u;
const REOPENED_MID = /(?<=[.!?;:])(\s+)(🔁\uFE0F?)(?=\s)/gu;

function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new WishEditError("unsupported");
  return value;
}

const endingOf = (line: string) => /\r?\n$/.exec(line)?.[0] ?? "";
const bodyOf = (line: string) => line.replace(/\r?\n$/, "");

type StatusChar = { ch: string; rawStart: number; rawEnd: number };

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
    if (r < rawSlice.length && rawSlice[r] === decoded[d]) {
      out.push({ ch: decoded[d]!, rawStart: rawStart0 + r, rawEnd: rawStart0 + r + 1 });
      r++;
      d++;
      continue;
    }
    // Backslash escape in CommonMark (e.g. `\.` -> `.`).
    if (r + 1 < rawSlice.length && rawSlice[r] === "\\" && rawSlice[r + 1] === decoded[d]) {
      out.push({ ch: decoded[d]!, rawStart: rawStart0 + r, rawEnd: rawStart0 + r + 2 });
      r += 2;
      d++;
      continue;
    }
    // Numeric or named HTML character reference (e.g. `&#128257;` -> `🔁`).
    const entity = /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/.exec(rawSlice.slice(r));
    if (entity) {
      const len = entity[0].length;
      const cp = decoded.codePointAt(d)!;
      const step = cp > 0xffff ? 2 : 1;
      for (let k = 0; k < step; k++) {
        out.push({ ch: decoded[d + k]!, rawStart: rawStart0 + r, rawEnd: rawStart0 + r + len });
      }
      r += len;
      d += step;
      continue;
    }
    out.push({ ch: decoded[d]!, rawStart: -1, rawEnd: -1 });
    d++;
  }
  return out;
}

// Line range [start, end), HTML comment spans, and flattened first-line statusText char map for `line`.
function itemMeta(markdown: string, line: number, rawLine?: string): {
  range: [number, number];
  htmlEndCols: { endCol: number; value: string }[];
  statusChars: StatusChar[];
} | null {
  const sourceText = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const lineText = rawLine ?? (sourceText.split(/\r?\n/)[line - 1] ?? "");
  for (const block of fromMarkdown(sourceText).children) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      if (item.position?.start.line !== line) continue;
      const htmlEndCols: { endCol: number; value: string }[] = [];
      const statusChars: StatusChar[] = [];
      let stopped = false;
      const first = item.children[0];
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
      return { range: [line - 1, item.position.end.line], htmlEndCols, statusChars };
    }
  }
  return null;
}

// Removes reopened `🔁` marks from `bodyBeforeMarker` using the exact AST `statusText` grammar from wishesMarkdown.ts.
function stripReopenedByStatusChars(
  bodyBeforeMarker: string,
  restStartIdx: number,
  statusChars: readonly StatusChar[],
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
    const delEnd = Math.max(...markChars.map((c) => c.rawEnd));
    // Also remove the preceding whitespace when it sits immediately before the mark in raw source.
    const wsChars = trimmed.slice(index, index + wsLen).filter((c) => c.rawStart >= 0);
    if (wsChars.length > 0 && Math.max(...wsChars.map((c) => c.rawEnd)) === delStart) {
      delStart = Math.min(...wsChars.map((c) => c.rawStart));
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
  spansToDelete.sort((a, b) => b[0] - a[0]);
  let result = bodyBeforeMarker;
  for (const [start, end] of spansToDelete) {
    result = `${result.slice(0, start)}${result.slice(end)}`;
  }
  return result;
}

function findWish(markdown: string, line: number, textMd: string) {
  const wish = parseWishes(markdown).sections.flatMap((section) => section.wishes).find((item) => item.line === line);
  if (!wish || wish.textMd !== textMd) throw new WishEditError("stale");
  return wish;
}

function applyOne(markdown: string, edit: WishEdit): string {
  const hadBom = markdown.startsWith("\uFEFF");
  const lines = markdown ? markdown.split(/(?<=\n)/) : [];
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const restoreBom = (text: string) => (hadBom && text && !text.startsWith("\uFEFF") ? `\uFEFF${text}` : text);
  if (edit.type === "add") {
    const model = parseWishes(markdown);
    const text = `${MARKERS[edit.status]} ${oneLine(edit.text)}`;
    // With no section named, a new wish goes to the last section of its own, never into "Waiting on the user".
    const section = edit.sectionLine === null
      ? model.sections.findLast((item) => !item.wishes.some((wish) => wish.waitingOnUser))
      : model.sections.find((item) => item.id === `section-${edit.sectionLine}`);
    const last = section?.wishes.at(-1);
    if (edit.sectionLine !== null && !last) throw new WishEditError("stale");
    if (!last) {
      // A list with only "Waiting on the user" gets its own section placed before it, so the wish isn't nested under it.
      const waiting = model.sections.find((item) => item.wishes.some((wish) => wish.waitingOnUser));
      const at = waiting ? Number(waiting.id.replace("section-", "")) - 1 : -1;
      if (at >= 0 && /^#{1,6}\s/.test(bodyOf(lines[at] ?? "").replace(/^\uFEFF/, ""))) {
        if (at === 0 && lines[0]?.startsWith("\uFEFF")) lines[0] = lines[0].slice(1);
        lines.splice(at, 0, `## Wishes${newline}`, newline, `- ${text}${newline}`, newline);
        return restoreBom(lines.join(""));
      }
      const body = markdown.replace(/(?:\r?\n)*$/, "");
      return `${body}${body ? `${newline}${newline}` : ""}## Wishes${newline}${newline}- ${text}${newline}`;
    }
    const meta = itemMeta(markdown, last.line);
    const prefix = BULLET.exec(bodyOf(lines[last.line - 1] ?? "").replace(/^\uFEFF/, ""))?.[1];
    if (!meta || !prefix) throw new WishEditError("unsupported");
    const { range } = meta;
    const prevIndex = range[1] - 1;
    if (prevIndex >= 0 && prevIndex < lines.length && !endingOf(lines[prevIndex] ?? "")) {
      lines[prevIndex] = `${lines[prevIndex]}${newline}`;
      lines.splice(range[1], 0, `${prefix}${text}`);
    } else {
      lines.splice(range[1], 0, `${prefix}${text}${newline}`);
    }
    return lines.join("");
  }
  const wish = findWish(markdown, edit.line, edit.textMd);
  const original = lines[edit.line - 1] ?? "";
  const lineBom = edit.line === 1 && original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rawLineBody = bodyOf(lineBom ? original.slice(1) : original);
  const meta = itemMeta(markdown, edit.line, rawLineBody);
  const match = BULLET.exec(rawLineBody);
  if (!meta || !match) throw new WishEditError("unsupported");
  const { range, htmlEndCols, statusChars } = meta;
  if (edit.type === "delete") {
    lines.splice(range[0], range[1] - range[0]);
    return restoreBom(lines.join(""));
  }
  const [, prefix = "- ", rest = ""] = match;
  if (/^(\*{1,2}|_{1,2})[✅🟡⬜🔁]/u.test(rest)) throw new WishEditError("unsupported");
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
  const marker = parsed.marker ? (edit.text === undefined ? parsed.markerSuffix : `${parsed.leadingSpaces}${parsed.marker.raw}`) : "";
  // The text field shows the wish's first paragraph, so only a one-line paragraph is rewritten.
  if (edit.text !== undefined && parsed.text !== edit.textMd.trim()) throw new WishEditError("unsupported");
  const status = edit.status ?? wish.status;
  const restStartIdx = rawLineBody.length - rest.length;
  let body: string;
  if (edit.text === undefined) {
    body = edit.status ? stripReopenedByStatusChars(parsed.bodyBeforeMarker, restStartIdx, statusChars) : parsed.bodyBeforeMarker;
  } else {
    const nextOneLine = oneLine(edit.text);
    const statusPrefix = status === "none" ? "" : `${MARKERS[status]} `;
    const probeLine = `- ${statusPrefix}${nextOneLine}`;
    const nextChars = itemMeta(`${probeLine}\n`, 1, probeLine)?.statusChars ?? [];
    body = stripReopenedByStatusChars(nextOneLine, 2 + statusPrefix.length, nextChars);
  }
  const ending = endingOf(original);
  const nextLineBody = status === "none" ? `${prefix}${body}${marker}` : `${prefix}${MARKERS[status]} ${body}${marker}`;
  lines[edit.line - 1] = `${lineBom}${nextLineBody}${ending}`;
  const out = lines.join("");
  // Reject edits that cause an existing PA marker to be swallowed into HTML/code syntax.
  if (parsed.marker) {
    const afterMeta = itemMeta(out, edit.line, nextLineBody);
    const markerIdx = nextLineBody.lastIndexOf(parsed.marker.raw);
    const expectedEndCol = markerIdx >= 0 ? markerIdx + parsed.marker.raw.length + 1 : -1;
    const stillHtml = afterMeta?.htmlEndCols.some((span) => span.value === parsed.marker!.raw && span.endCol === expectedEndCol) ?? false;
    if (!stillHtml) throw new WishEditError("unsupported");
  }
  return out;
}

// An edit names its wish by line and current text; the caller also checks the file revision it was made against.
export const applyWishEdit = applyOne;
