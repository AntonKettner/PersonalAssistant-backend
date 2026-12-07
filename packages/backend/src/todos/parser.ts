import { fromMarkdown } from "mdast-util-from-markdown";
import { isPaMarkerComment, parseTrailingMarker, type PaMarker } from "../core/markers";
import { PathSafetyError } from "../core/safety";

const TASK_LINE = /^([ \t]*)([-*+]) \[([ xX])\] ([^\r\n]+)$/;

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
  unsafeMarkerEnd?: boolean;
};

export function lineEnding(line: string): string {
  return /\r?\n$/.exec(line)?.[0] ?? "";
}

export function splitLinesPreservingEndings(source: string): string[] {
  return source ? source.split(/(?<=\n)/) : [];
}

type MdPosition = {
  start?: { line?: number; offset?: number };
  end?: { line?: number; offset?: number };
};
type MdNode = { type: string; value?: string; position?: MdPosition; children?: MdNode[] };

// Single CommonMark AST pass: finds fenced code lines, rejects unclosed fences, and locates genuine list items.
function inspectMarkdown(source: string, name: string): {
  fenced: Set<number>;
  listItemLines: Set<number>;
  unsafeMarkerLines: Set<number>;
} {
  const normalized = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const tree = fromMarkdown(normalized) as unknown as MdNode;
  const fenced = new Set<number>();
  const listItemLines = new Set<number>();
  const unsafeMarkerLines = new Set<number>();

  const walk = (node: MdNode) => {
    if (node.type === "code" && node.position?.start?.offset !== undefined && node.position?.end?.offset !== undefined) {
      const raw = normalized.slice(node.position.start.offset, node.position.end.offset);
      const open = /^(`{3,}|~{3,})/.exec(raw);
      if (open) {
        const ch = open[1]![0]!;
        const len = open[1]!.length;
        const startLine = node.position.start.line ?? 1;
        const endLine = node.position.end.line ?? startLine;
        for (let line = startLine; line <= endLine; line++) fenced.add(line - 1);
        const rawLines = raw.split(/\r?\n/);
        const lastRaw = rawLines[rawLines.length - 1] ?? "";
        const closeRe = new RegExp(`^[ \\t>]*${ch}{${len},}[ \\t]*$`);
        const valueLineCount = !node.value ? 0 : node.value.split(/\r?\n/).length;
        const closed =
          !raw.endsWith("\n") &&
          !raw.endsWith("\r") &&
          rawLines.length >= 2 &&
          closeRe.test(lastRaw) &&
          valueLineCount <= rawLines.length - 2;
        if (!closed) throw new PathSafetyError(`${name} has an unclosed code fence`);
      }
    }
    if (node.type === "listItem" && node.position?.start?.line) {
      const startLine = node.position.start.line;
      listItemLines.add(startLine);
      const firstChild = node.children?.[0];
      if (firstChild?.type === "paragraph" && firstChild.children) {
        const checkInline = (inline: MdNode) => {
          const sLine = inline.position?.start?.line ?? 0;
          const eLine = inline.position?.end?.line ?? 0;
          if ((inline.type === "inlineCode" || inline.type === "html") && sLine <= startLine && eLine > startLine) {
            unsafeMarkerLines.add(startLine);
          }
          if (inline.children) for (const child of inline.children) checkInline(child);
        };
        for (const child of firstChild.children) checkInline(child);
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  };
  walk(tree);
  return { fenced, listItemLines, unsafeMarkerLines };
}

export function fencedLines(lines: readonly string[], name: string): Set<number> {
  const source = lines.some((line) => line.endsWith("\n")) ? lines.join("") : lines.join("\n");
  return inspectMarkdown(source, name).fenced;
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
  const unclosedHtmlComment = parsed.bodyBeforeMarker.lastIndexOf("<!--") > parsed.bodyBeforeMarker.lastIndexOf("-->");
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
    ...(unclosedHtmlComment ? { unsafeMarkerEnd: true } : {}),
  };
}

// Parses all top-level and nested task lines in a Markdown file, skipping code blocks and HTML comments.
export function parseTodoLines(source: string, name = "Todos file"): { lines: string[]; fenced: Set<number>; tasks: ParsedTask[] } {
  const lines = splitLinesPreservingEndings(source);
  const { fenced, listItemLines, unsafeMarkerLines } = inspectMarkdown(source, name);
  const tasks: ParsedTask[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (fenced.has(index) || !listItemLines.has(index + 1)) continue;
    const task = parseTaskLine(lines[index] ?? "", index);
    if (task) {
      if (unsafeMarkerLines.has(task.line)) task.unsafeMarkerEnd = true;
      tasks.push(task);
    }
  }
  return { lines, fenced, tasks };
}
