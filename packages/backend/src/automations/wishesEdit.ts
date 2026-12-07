import { fromMarkdown } from "mdast-util-from-markdown";
import { parseTrailingMarker } from "../core/markers";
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
// The parser also reads a done wish as reopened from a 🔁 at its end or after a sentence (including closing emphasis).
const REOPENED_MARKS = /\s+🔁️?(?=[ \t]*$)|(?<=[.!?;:][*_`)\]]*)\s+🔁️?(?=\s)/gu;

function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new WishEditError("unsupported");
  return value;
}

const endingOf = (line: string) => /\r?\n$/.exec(line)?.[0] ?? "";
const bodyOf = (line: string) => line.replace(/\r?\n$/, "");

// Line range [start, end), HTML comment spans, and plain text spans for the list item whose bullet is on `line`.
function itemMeta(markdown: string, line: number): {
  range: [number, number];
  htmlEndCols: { endCol: number; value: string }[];
  textSpans: { startCol: number; endCol: number }[];
} | null {
  const sourceText = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  for (const block of fromMarkdown(sourceText).children) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      if (item.position?.start.line !== line) continue;
      const htmlEndCols: { endCol: number; value: string }[] = [];
      const textSpans: { startCol: number; endCol: number }[] = [];
      const first = item.children[0];
      const collect = (nodes: unknown[], inTextContainer: boolean) => {
        for (const raw of nodes) {
          const node = raw as {
            type?: string;
            value?: string;
            position?: { start?: { line?: number; column?: number }; end?: { line?: number; column?: number } };
            children?: unknown[];
          };
          if (node.type === "html" && node.value && node.position?.start?.line === line && node.position?.end?.column !== undefined) {
            htmlEndCols.push({ endCol: node.position.end.column, value: node.value });
          } else if (
            inTextContainer &&
            node.type === "text" &&
            node.position?.start?.line === line &&
            node.position.start.column !== undefined
          ) {
            const endCol = node.position.end?.line === line ? node.position.end.column : Number.POSITIVE_INFINITY;
            if (endCol !== undefined) textSpans.push({ startCol: node.position.start.column, endCol });
          } else if (node.children && (node.type === "emphasis" || node.type === "strong")) {
            collect(node.children, inTextContainer);
          } else if (node.children) {
            collect(node.children, false);
          }
        }
      };
      if (first?.type === "paragraph") collect(first.children, true);
      return { range: [line - 1, item.position.end.line], htmlEndCols, textSpans };
    }
  }
  return null;
}

// Removes reopened `🔁` marks only where they fall inside AST `text` nodes (never inside inline code).
function stripReopenedInTextSpans(
  bodyBeforeMarker: string,
  restStartCol: number,
  textSpans: readonly { startCol: number; endCol: number }[],
): string {
  return bodyBeforeMarker.replace(REOPENED_MARKS, (match, offset: number) => {
    const emojiOffset = match.indexOf("🔁");
    const col = restStartCol + offset + (emojiOffset >= 0 ? emojiOffset : 0);
    return textSpans.some((span) => col >= span.startCol && col < span.endCol) ? "" : match;
  });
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
  const meta = itemMeta(markdown, edit.line);
  const original = lines[edit.line - 1] ?? "";
  const lineBom = edit.line === 1 && original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rawLineBody = bodyOf(lineBom ? original.slice(1) : original);
  const match = BULLET.exec(rawLineBody);
  if (!meta || !match) throw new WishEditError("unsupported");
  const { range, htmlEndCols, textSpans } = meta;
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
  const restStartCol = rawLineBody.length - rest.length + 1;
  let body: string;
  if (edit.text === undefined) {
    body = edit.status ? stripReopenedInTextSpans(parsed.bodyBeforeMarker, restStartCol, textSpans) : parsed.bodyBeforeMarker;
  } else {
    const nextOneLine = oneLine(edit.text);
    const statusPrefix = status === "none" ? "" : `${MARKERS[status]} `;
    const nextSpans = itemMeta(`- ${statusPrefix}${nextOneLine}\n`, 1)?.textSpans ?? [];
    body = stripReopenedInTextSpans(nextOneLine, 3 + statusPrefix.length, nextSpans);
  }
  const ending = endingOf(original);
  lines[edit.line - 1] = status === "none" ? `${lineBom}${prefix}${body}${marker}${ending}` : `${lineBom}${prefix}${MARKERS[status]} ${body}${marker}${ending}`;
  return lines.join("");
}

// An edit names its wish by line and current text; the caller also checks the file revision it was made against.
export const applyWishEdit = applyOne;
