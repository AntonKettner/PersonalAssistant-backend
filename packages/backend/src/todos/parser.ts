import { type TodoStatus } from "@pa/shared";
import { fromMarkdown } from "mdast-util-from-markdown";
import { isPaMarkerComment, parseTrailingMarker, type PaMarker } from "../core/markers";
import { PathSafetyError } from "../core/safety";

const TASK_LINE = /^([ \t]*)([-*+]) \[([ /xX-])\] ([^\r\n]+)$/;
const NOTE_LINE = /^([ \t]*)([-*+])[ \t]+Note:[ \t]+([^\r\n]+)$/i;

export type ParsedTask = {
  index: number;
  line: number;
  endLine: number;
  outerEndLine: number;
  firstBlockEndLine: number;
  bom: string;
  indent: string;
  bullet: "-" | "*" | "+";
  box: " " | "/" | "x" | "X" | "-";
  status: TodoStatus;
  done: boolean;
  text: string;
  note: string | null;
  noteLine: number | null;
  bodyBeforeMarker: string;
  marker: PaMarker | null;
  leadingSpaces: string;
  trailingSpaces: string;
  markerSuffix: string;
  ending: string;
  raw: string;
  hasHardBreak?: boolean;
  hasContinuationLine?: boolean;
  unsafeMarkerEnd?: boolean;
};

export function lineEnding(line: string): string {
  return /\r?\n$/.exec(line)?.[0] ?? "";
}

/** A heading's title: no opening `#`s, no CommonMark closing run (` ##`, so `C#` stays), single spaces. */
export const headingTitle = (heading: string) =>
  heading.replace(/^#{1,6}[ \t]+/, "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").replace(/\s+/g, " ").trim();

export function splitLinesPreservingEndings(source: string): string[] {
  return source ? source.split(/(?<=\n)/) : [];
}

type MdPosition = {
  start?: { line?: number; column?: number; offset?: number };
  end?: { line?: number; column?: number; offset?: number };
};
type MdNode = { type: string; depth?: number; value?: string; url?: string; identifier?: string; position?: MdPosition; children?: MdNode[] };

type HtmlSpan = { startCol: number; endCol: number; value: string };
type ListItemMeta = {
  endLine: number;
  outerEndLine: number;
  firstBlockEndLine: number;
  htmlComments: HtmlSpan[];
  hasHardBreak: boolean;
  hasContinuationLine: boolean;
  unsafeMarkerEnd: boolean;
  note: string | null;
  noteLine: number | null;
};

const MULTILINE_UNSAFE_INLINE = new Set(["inlineCode", "html", "link", "image", "linkReference", "imageReference"]);

type MarkdownFacts = {
  fenced: Set<number>;
  codeBlockSignatures: string[];
  headingSignatures: string[];
  headingDepths: Map<number, number>;
  listItems: Map<number, ListItemMeta>;
};

// Bounded by total text size, so old revisions of large files can't pile up in a long-running backend.
const INSPECTED_MAX_CHARS = 16_000_000;
let inspectedChars = 0;
const inspected = new Map<string, MarkdownFacts>();

// The AST pass is the costly part of every read, so its facts are kept per text and handed out as copies.
function inspectMarkdown(source: string, name: string): MarkdownFacts {
  let facts = inspected.get(source);
  if (!facts) {
    facts = inspectMarkdownNow(source, name);
    if (source.length > INSPECTED_MAX_CHARS / 4) return facts;
    for (const oldest of inspected.keys()) {
      if (inspectedChars + source.length <= INSPECTED_MAX_CHARS) break;
      inspected.delete(oldest);
      inspectedChars -= oldest.length;
    }
    inspected.set(source, facts);
    inspectedChars += source.length;
  }
  return {
    fenced: new Set(facts.fenced),
    codeBlockSignatures: [...facts.codeBlockSignatures],
    headingSignatures: [...facts.headingSignatures],
    headingDepths: new Map(facts.headingDepths),
    listItems: facts.listItems,
  };
}

// Single CommonMark AST pass: finds fenced code lines, rejects unclosed fences, and collects list-item metadata.
function inspectMarkdownNow(source: string, name: string): MarkdownFacts {
  const normalized = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const rawLines = normalized.split(/\r?\n/);
  const tree = fromMarkdown(normalized) as unknown as MdNode;
  const fenced = new Set<number>();
  const codeBlockSignatures: string[] = [];
  const headingSignatures: string[] = [];
  const headingDepths = new Map<number, number>();
  const listItems = new Map<number, ListItemMeta>();

  const walk = (node: MdNode, enclosingEndLine?: number) => {
    if (node.type === "heading" && node.position?.start?.line && node.depth) headingDepths.set(node.position.start.line - 1, node.depth);
    if (node.type === "heading" && node.position?.start?.offset !== undefined && node.position?.end?.offset !== undefined) {
      headingSignatures.push(normalized.slice(node.position.start.offset, node.position.end.offset));
    }
    if (node.type === "code") {
      codeBlockSignatures.push(node.value ?? "");
      if (node.position?.start?.offset !== undefined && node.position?.end?.offset !== undefined) {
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
    }
    let nextEnclosingEnd = enclosingEndLine;
    if (node.type === "listItem" && node.position?.start?.line) {
      const startLine = node.position.start.line;
      const endLine = node.position.end?.line ?? startLine;
      const outerEndLine = enclosingEndLine ?? endLine;
      nextEnclosingEnd = outerEndLine;
      const htmlComments: HtmlSpan[] = [];
      let hasHardBreak = false;
      let hasContinuationLine = false;
      let unsafeMarkerEnd = false;
      const firstChild = node.children?.[0];
      const firstBlockEndLine = firstChild?.position?.end?.line ?? startLine;
      if ((firstChild?.type === "paragraph" || firstChild?.type === "heading") && firstChild.children) {
        hasContinuationLine = (firstChild.position?.end?.line ?? startLine) > startLine;
        const inspectInline = (inline: MdNode) => {
          const sLine = inline.position?.start?.line ?? 0;
          const eLine = inline.position?.end?.line ?? 0;
          if (
            inline.type === "html" &&
            inline.value &&
            sLine === startLine &&
            eLine === startLine &&
            inline.position?.start?.column !== undefined &&
            inline.position?.end?.column !== undefined
          ) {
            htmlComments.push({
              startCol: inline.position.start.column,
              endCol: inline.position.end.column,
              value: inline.value,
            });
          }
          if (inline.type === "break" && sLine === startLine) {
            hasHardBreak = true;
          }
          if (MULTILINE_UNSAFE_INLINE.has(inline.type) && sLine <= startLine && eLine > startLine) {
            unsafeMarkerEnd = true;
          }
          if (inline.children) for (const child of inline.children) inspectInline(child);
        };
        for (const child of firstChild.children) inspectInline(child);
      }
      let note: string | null = null;
      let noteLine: number | null = null;
      for (const child of (node.children ?? []).slice(1)) {
        if (child.type !== "list" || note !== null) continue;
        for (const subItem of child.children ?? []) {
          if (subItem.type !== "listItem") continue;
          const sLine = subItem.position?.start?.line;
          const eLine = subItem.position?.end?.line;
          if (sLine === undefined || eLine !== sLine || subItem.children?.length !== 1 || subItem.children[0]?.type !== "paragraph") {
            continue;
          }
          const rawSub = rawLines[sLine - 1] ?? "";
          if (TASK_LINE.test(rawSub)) continue;
          const noteMatch = NOTE_LINE.exec(rawSub);
          if (noteMatch?.[3]?.trim()) {
            note = noteMatch[3].trim();
            noteLine = sLine;
            break;
          }
        }
      }
      listItems.set(startLine, {
        endLine,
        outerEndLine,
        firstBlockEndLine,
        htmlComments,
        hasHardBreak,
        hasContinuationLine,
        unsafeMarkerEnd,
        note,
        noteLine,
      });
    }
    if (node.children) {
      for (const child of node.children) walk(child, nextEnclosingEnd);
    }
  };
  walk(tree);
  return { fenced, codeBlockSignatures, headingSignatures, headingDepths, listItems };
}

export function fencedLines(lines: readonly string[], name: string): Set<number> {
  const source = lines.some((line) => line.endsWith("\n")) ? lines.join("") : lines.join("\n");
  return inspectMarkdown(source, name).fenced;
}

/** The file's ATX headings as CommonMark reads them (untitled ones only bound sections): what the digest lists is what the writer finds. */
export function sectionHeadings(lines: readonly string[]): { index: number; level: number; title: string }[] {
  const source = lines.some((line) => line.endsWith("\n")) ? lines.join("") : lines.join("\n");
  const { headingDepths } = inspectMarkdown(source, "Markdown file");
  const headings: { index: number; level: number; title: string }[] = [];
  for (const [index, level] of [...headingDepths].sort(([a], [b]) => a - b)) {
    const line = (lines[index] ?? "").replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
    if (/^#{1,6}(?:[ \t]|$)/.test(line)) headings.push({ index, level, title: headingTitle(line) });
  }
  return headings;
}

// Serializes the structural shape of a list item, ignoring an inserted PA html marker and its preceding separator space.
function blockShape(markdown: string, ignoreHtml?: string): { shape: string; sawIgnored: boolean } {
  const normalized = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const tree = fromMarkdown(normalized) as unknown as MdNode;
  let sawIgnored = false;
  const strip = (node: MdNode): unknown => {
    if (ignoreHtml && node.type === "html" && node.value === ignoreHtml) {
      sawIgnored = true;
      return null;
    }
    const rawChildren = node.children ?? [];
    const stripped: unknown[] = [];
    for (let i = 0; i < rawChildren.length; i++) {
      const child = rawChildren[i]!;
      const next = rawChildren[i + 1];
      if (
        ignoreHtml &&
        child.type === "text" &&
        child.value !== undefined &&
        /^[ \t]+$/.test(child.value) &&
        next?.type === "html" &&
        next.value === ignoreHtml
      ) {
        continue;
      }
      const mapped = strip(child);
      if (mapped !== null) stripped.push(mapped);
    }
    const children: unknown[] = [];
    for (const child of stripped) {
      const prev = children[children.length - 1] as { type?: string } | undefined;
      if (prev?.type === "text" && (child as { type?: string }).type === "text") continue;
      children.push(child);
    }
    return {
      type: node.type,
      ...(node.url !== undefined ? { url: node.url } : {}),
      ...(node.identifier !== undefined ? { identifier: node.identifier } : {}),
      ...(node.type === "inlineCode" || node.type === "code" || node.type === "html" ? { value: node.value } : {}),
      ...(children.length > 0 ? { children } : {}),
    };
  };
  const out = strip(tree);
  return { shape: JSON.stringify(out), sawIgnored };
}

// Serializes the surviving Markdown block structure, omitting listItems starting on `excludedLines` (1-based).
export function survivingBlockStructure(source: string, excludedLines?: ReadonlySet<number>): string {
  const normalized = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const tree = fromMarkdown(normalized) as unknown as MdNode;
  const coalesce = (nodes: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const item of nodes) {
      const prev = out.at(-1) as { type?: string; ordered?: boolean; children?: unknown[] } | undefined;
      const cur = item as { type?: string; ordered?: boolean; children?: unknown[] };
      if (prev?.type === "list" && cur.type === "list" && !prev.ordered && !cur.ordered && prev.children && cur.children) {
        prev.children.push(...cur.children);
      } else {
        out.push(item);
      }
    }
    return out;
  };
  const serialize = (node: MdNode): unknown => {
    const startLine = node.position?.start?.line;
    if (node.type === "listItem" && startLine !== undefined && excludedLines?.has(startLine)) {
      return null;
    }
    if (node.type === "list") {
      const items = (node.children ?? []).map(serialize).filter((c) => c !== null);
      const ordered = Boolean((node as { ordered?: boolean }).ordered);
      return items.length > 0 ? { type: "list", ordered, children: items } : null;
    }
    if (node.type === "listItem") {
      // Keep non-first-paragraph children (nested lists, continuations, code blocks) to detect reparenting.
      const children = coalesce((node.children ?? []).map(serialize).filter((c) => c !== null));
      return { type: "listItem", children };
    }
    if (node.type === "code" || node.type === "html" || node.type === "thematicBreak") {
      return { type: node.type, ...(node.value !== undefined ? { value: node.value } : {}) };
    }
    if (node.type === "heading" && node.position?.start?.offset !== undefined && node.position?.end?.offset !== undefined) {
      return { type: "heading", raw: normalized.slice(node.position.start.offset, node.position.end.offset) };
    }
    if (node.children) {
      const children = coalesce(node.children.map(serialize).filter((c) => c !== null));
      return { type: node.type, ...(children.length > 0 ? { children } : {}) };
    }
    return { type: node.type, ...(node.value !== undefined ? { value: node.value } : {}) };
  };
  return JSON.stringify(serialize(tree));
}

// Verifies that stamping `markerRaw` into a list item produces an AST HTML marker without changing Markdown structure.
export function isSafeMarkerStamp(beforeItem: string, afterItem: string, markerRaw: string): boolean {
  const before = blockShape(beforeItem);
  const after = blockShape(afterItem, markerRaw);
  return after.sawIgnored && before.shape === after.shape;
}

// Parses a single line outside code fences as a top-level or nested Markdown task; null when it isn't one.
export function parseTaskLine(rawLine: string, index = 0, meta?: ListItemMeta): ParsedTask | null {
  const ending = lineEnding(rawLine);
  const withoutEnding = ending ? rawLine.slice(0, -ending.length) : rawLine;
  const bom = index === 0 && withoutEnding.startsWith("\uFEFF") ? "\uFEFF" : "";
  const bodyLine = bom ? withoutEnding.slice(bom.length) : withoutEnding;
  const match = TASK_LINE.exec(bodyLine);
  if (!match) return null;
  const indent = match[1] ?? "";
  const bullet = (match[2] ?? "-") as "-" | "*" | "+";
  const box = (match[3] ?? " ") as " " | "/" | "x" | "X" | "-";
  const status: TodoStatus = box === "x" || box === "X" ? "done" : box === "/" ? "partly" : box === "-" ? "parked" : "open";
  const rest = match[4] ?? "";
  let parsed = parseTrailingMarker(rest);
  // Require the trailing marker's exact 1-based column span to match a genuine CommonMark HTML AST node.
  if (parsed.marker && meta) {
    const restStartCol = indent.length + 6 + 1;
    const markerStartCol = restStartCol + parsed.bodyBeforeMarker.length + parsed.leadingSpaces.length;
    const matchedAst = meta.htmlComments.some(
      (span) => span.value === parsed.marker!.raw && span.startCol === markerStartCol,
    );
    if (!matchedAst) {
      parsed = { text: rest.trim(), bodyBeforeMarker: rest, marker: null, leadingSpaces: "", trailingSpaces: "", markerSuffix: "" };
    }
  }
  // A body that is empty or only a PA marker is never a valid task.
  if (!parsed.text || isPaMarkerComment(parsed.text)) return null;
  return {
    index,
    line: index + 1,
    endLine: meta?.endLine ?? index + 1,
    outerEndLine: meta?.outerEndLine ?? meta?.endLine ?? index + 1,
    firstBlockEndLine: meta?.firstBlockEndLine ?? index + 1,
    bom,
    indent,
    bullet,
    box,
    status,
    done: status === "done",
    text: parsed.text,
    note: meta?.note ?? null,
    noteLine: meta?.noteLine ?? null,
    bodyBeforeMarker: parsed.bodyBeforeMarker,
    marker: parsed.marker,
    leadingSpaces: parsed.leadingSpaces,
    trailingSpaces: parsed.trailingSpaces,
    markerSuffix: parsed.markerSuffix,
    ending,
    raw: rawLine,
    ...(meta?.hasHardBreak ? { hasHardBreak: true } : {}),
    ...(meta?.hasContinuationLine ? { hasContinuationLine: true } : {}),
    ...(meta?.unsafeMarkerEnd ? { unsafeMarkerEnd: true } : {}),
  };
}

// Parses all top-level and nested task lines in a Markdown file, skipping code blocks and HTML comments.
export function parseTodoLines(source: string, name = "Todos file"): {
  lines: string[];
  fenced: Set<number>;
  codeBlockSignatures: string[];
  headingSignatures: string[];
  tasks: ParsedTask[];
} {
  const lines = splitLinesPreservingEndings(source);
  const { fenced, codeBlockSignatures, headingSignatures, listItems } = inspectMarkdown(source, name);
  const tasks: ParsedTask[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (fenced.has(index)) continue;
    const meta = listItems.get(index + 1);
    if (!meta) continue;
    const task = parseTaskLine(lines[index] ?? "", index, meta);
    if (task) tasks.push(task);
  }
  return { lines, fenced, codeBlockSignatures, headingSignatures, tasks };
}
