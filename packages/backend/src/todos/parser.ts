import { isPaMarkerComment, parseTrailingMarker, type PaMarker } from "../core/markers";
import { PathSafetyError } from "../core/safety";

const TASK_LINE = /^([ \t]*)([-*+]) \[([ xX])\] ([^\r\n]+)$/;

export type ParsedTask = {
  index: number;
  line: number;
  indent: string;
  bullet: "-" | "*" | "+";
  box: " " | "x" | "X";
  done: boolean;
  text: string;
  bodyBeforeMarker: string;
  marker: PaMarker | null;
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

export function fencedLines(lines: readonly string[], name: string): Set<number> {
  const fenced = new Set<number>();
  let fence: string | null = null;
  lines.forEach((raw, index) => {
    // A file's leading BOM is not text, so a fence on its first line still opens.
    const line = index === 0 ? raw.replace(/^\uFEFF/, "") : raw;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null && marker) {
      fence = marker;
      fenced.add(index);
    } else if (fence !== null) {
      fenced.add(index);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length)) fence = null;
    }
  });
  if (fence !== null) throw new PathSafetyError(`${name} has an unclosed code fence`);
  return fenced;
}

// Parses a single line outside code fences as a top-level or nested Markdown task; null when it isn't one.
export function parseTaskLine(rawLine: string, index = 0): ParsedTask | null {
  const ending = lineEnding(rawLine);
  const withoutEnding = ending ? rawLine.slice(0, -ending.length) : rawLine;
  const match = TASK_LINE.exec(withoutEnding);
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
    indent,
    bullet,
    box,
    done: box !== " ",
    text: parsed.text,
    bodyBeforeMarker: parsed.bodyBeforeMarker,
    marker: parsed.marker,
    markerSuffix: parsed.markerSuffix,
    ending,
    raw: rawLine,
  };
}

// Parses all top-level and nested task lines in a Markdown file, skipping fenced code blocks.
export function parseTodoLines(source: string, name = "Todos file"): { lines: string[]; fenced: Set<number>; tasks: ParsedTask[] } {
  const lines = splitLinesPreservingEndings(source);
  const fenced = fencedLines(lines, name);
  const tasks: ParsedTask[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (fenced.has(index)) continue;
    const task = parseTaskLine(lines[index] ?? "", index);
    if (task) tasks.push(task);
  }
  return { lines, fenced, tasks };
}
