import { fromMarkdown } from "mdast-util-from-markdown";
import { isPaMarkerComment, parseTrailingMarker, type PaMarker } from "../core/markers";
import { PathSafetyError } from "../core/safety";

const TASK_LINE = /^([ \t]*)([-*+]) \[([ xX])\] ([^\r\n]+)$/;
const LIST_ITEM_LINE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])(?:([ \t]+)|$)/;

export type ParsedTask = {
  index: number;
  line: number;
  bom: string;
  indent: string;
  bullet: "-" | "*" | "+";
  box: " " | "x" | "X";
  done: boolean;
  text: string;
  bodyBeforeMarker: string;
  marker: PaMarker | null;
  leadingSpaces: string;
  trailingSpaces: string;
  markerSuffix: string;
  ending: string;
  raw: string;
};

export function lineEnding(line: string): string {
  return /\r?\n$/.exec(line)?.[0] ?? "";
}

export function splitLinesPreservingEndings(source: string): string[] {
  return source ? source.split(/(?<=\n)/) : [];
}

function advanceColumn(startCol: number, whitespace: string): number {
  let column = startCol;
  for (const ch of whitespace) {
    column = ch === "\t" ? column + 4 - (column % 4) : column + 1;
  }
  return column;
}

// Tracks top-level and list-container code fences so unclosed fences always fail closed with PathSafetyError.
export function fencedLines(lines: readonly string[], name: string): Set<number> {
  const fenced = new Set<number>();
  let fence: { char: string; length: number; maxCloseIndent: number } | null = null;
  const listContentIndents: number[] = [];

  lines.forEach((raw, index) => {
    // A file's leading BOM is not text, so a fence on its first line still opens.
    const withoutEnding = raw.replace(/\r?\n$/, "");
    const line = index === 0 ? withoutEnding.replace(/^\uFEFF/, "") : withoutEnding;
    const leadMatch = /^([ \t]*)/.exec(line);
    const col = advanceColumn(0, leadMatch?.[1] ?? "");
    const trimmed = line.slice(leadMatch?.[1]?.length ?? 0);

    if (fence !== null) {
      fenced.add(index);
      const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(trimmed);
      if (
        closeMatch &&
        closeMatch[1]![0] === fence.char &&
        closeMatch[1]!.length >= fence.length &&
        col <= fence.maxCloseIndent
      ) {
        fence = null;
      }
      return;
    }

    if (trimmed.length === 0) return;

    while (listContentIndents.length > 0 && col < listContentIndents[listContentIndents.length - 1]!) {
      listContentIndents.pop();
    }
    const containerIndent = listContentIndents[listContentIndents.length - 1] ?? 0;

    const tryOpenFence = (candidate: string, candidateCol: number, baseContainer: number): boolean => {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(candidate);
      if (!openMatch || candidateCol > baseContainer + 3) return false;
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (marker[0] === "`" && info.includes("`")) return false;
      fence = { char: marker[0]!, length: marker.length, maxCloseIndent: baseContainer + 3 };
      fenced.add(index);
      return true;
    };

    if (tryOpenFence(trimmed, col, containerIndent)) return;

    const listMatch = LIST_ITEM_LINE.exec(line);
    if (listMatch && col <= containerIndent + 3) {
      const markerLen = listMatch[0].length - listMatch[1]!.length - (listMatch[2]?.length ?? 0);
      const afterMarkerCol = col + markerLen;
      const afterSpaces = listMatch[2] ?? "";
      const restOfLine = line.slice(listMatch[0].length);
      // CommonMark: an empty list item or one with >4 spaces after marker has content indent = markerEnd + 1.
      const spacesWidth = advanceColumn(afterMarkerCol, afterSpaces) - afterMarkerCol;
      const contentCol = restOfLine.length === 0 || spacesWidth > 4 ? afterMarkerCol + 1 : afterMarkerCol + Math.max(1, spacesWidth);
      listContentIndents.push(contentCol);
      if (restOfLine.length > 0 && spacesWidth <= 4) {
        tryOpenFence(restOfLine, contentCol, contentCol);
      }
    }
  });

  if (fence !== null) throw new PathSafetyError(`${name} has an unclosed code fence`);
  return fenced;
}

type MdNode = { type: string; position?: { start?: { line?: number } }; children?: MdNode[] };

// Collects 1-based line numbers of genuine CommonMark list items, excluding HTML comments and code blocks.
function markdownListItemLines(source: string): Set<number> {
  const normalized = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const tree = fromMarkdown(normalized) as unknown as MdNode;
  const result = new Set<number>();
  const walk = (node: MdNode) => {
    if (node.type === "listItem" && node.position?.start?.line) {
      result.add(node.position.start.line);
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  };
  walk(tree);
  return result;
}

// Parses a single line outside code fences as a top-level or nested Markdown task; null when it isn't one.
export function parseTaskLine(rawLine: string, index = 0): ParsedTask | null {
  const ending = lineEnding(rawLine);
  const withoutEnding = ending ? rawLine.slice(0, -ending.length) : rawLine;
  const bom = index === 0 && withoutEnding.startsWith("\uFEFF") ? "\uFEFF" : "";
  const bodyLine = bom ? withoutEnding.slice(bom.length) : withoutEnding;
  const match = TASK_LINE.exec(bodyLine);
  if (!match) return null;
  const indent = match[1] ?? "";
  const bullet = (match[2] ?? "-") as "-" | "*" | "+";
  const box = (match[3] ?? " ") as " " | "x" | "X";
  const rest = match[4] ?? "";
  const parsed = parseTrailingMarker(rest);
  // A body that is empty or only a PA marker is never a valid task.
  if (!parsed.text || isPaMarkerComment(parsed.text)) return null;
  return {
    index,
    line: index + 1,
    bom,
    indent,
    bullet,
    box,
    done: box !== " ",
    text: parsed.text,
    bodyBeforeMarker: parsed.bodyBeforeMarker,
    marker: parsed.marker,
    leadingSpaces: parsed.leadingSpaces,
    trailingSpaces: parsed.trailingSpaces,
    markerSuffix: parsed.markerSuffix,
    ending,
    raw: rawLine,
  };
}

// Parses all top-level and nested task lines in a Markdown file, skipping code blocks and HTML comments.
export function parseTodoLines(source: string, name = "Todos file"): { lines: string[]; fenced: Set<number>; tasks: ParsedTask[] } {
  const lines = splitLinesPreservingEndings(source);
  const fenced = fencedLines(lines, name);
  const listLines = markdownListItemLines(source);
  const tasks: ParsedTask[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (fenced.has(index) || !listLines.has(index + 1)) continue;
    const task = parseTaskLine(lines[index] ?? "", index);
    if (task) tasks.push(task);
  }
  return { lines, fenced, tasks };
}
