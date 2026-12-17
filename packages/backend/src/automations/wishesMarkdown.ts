import { type ItemCategory, type ItemOrigin, type TodoStatus, type WishCoverage, type WishSubItem } from "@pa/shared";
import { fromMarkdown } from "mdast-util-from-markdown";
import { isPaMarkerComment, markerCategory, markerWaiting, markerWaitOn, markerSnooze, parseTrailingMarker, type ParsedTrailingMarker } from "../core/markers";

export type { WishSubItem } from "@pa/shared";

type Block = ReturnType<typeof fromMarkdown>["children"][number];
type Paragraph = Extract<Block, { type: "paragraph" }>;
type Inline = Paragraph["children"][number];
type Link = Extract<Inline, { type: "link" }>;

export type ActiveWishStatus = "open" | "partly" | "done" | "parked";
export type WishStatus = ActiveWishStatus | "none";
export type Counts = Record<WishStatus, number>;
export type Source = { threadId: string; title: string | null; link: string | null };
type Change = "app" | "backend" | "both";
type Council = { members: string[]; rounds: { round: number; scores: (number | null)[] }[]; note: string | null };
export type Review = { change: Change | null; council: Council | "none" | null };
export type LinkedTodoSummary = {
  id: string;
  text: string;
  status: TodoStatus;
  note: string | null;
  projectId: string;
  file: string;
  coverage: WishCoverage;
};
export type Wish = {
  mergedIds?: string[];
  id: string;
  status: WishStatus;
  derivedStatus: ActiveWishStatus | null;
  effectiveStatus: ActiveWishStatus;
  linkedTodos: LinkedTodoSummary[];
  waitingOnUser: boolean;
  // Who the owner waits on to move it: a name, or "" for someone unnamed.
  waitingOn?: string;
  textMd: string;
  detailMd: string | null;
  subItems?: WishSubItem[];
  // The authenticated pa marker id on the line, before duplicate ids are made unique.
  markerId?: string;
  // Whether that marker ends the headline line, the only place a snooze edit can rewrite.
  markerOnHeadline?: boolean;
  sheetOnly?: boolean;
  // The snooze time in that marker, while the wish is set aside until then.
  snoozedUntil?: string;
  // The category in that marker.
  category?: ItemCategory;
  // Set on the list DTO when the wish's own marker is unique, so a snooze can be stored.
  snoozable?: boolean;
  note: string | null;
  review: Review | null;
  source: Source | null;
  sources: Source[];
  derivedFrom?: { kind: "meeting" | "thread"; title: string | null };
  /** Who created the wish, kept through edits. */
  origin?: ItemOrigin;
  line: number;
};
type Section = { waitingSection?: boolean; id: string; title: string; source: Source | null; wishes: Wish[]; counts: Counts };
export type WishesModel = { sections: Section[]; counts: Counts };

export const emptyWishes = (): WishesModel => ({ sections: [], counts: { open: 0, partly: 0, done: 0, parked: 0, none: 0 } });

// Computes derived wish status from linked to-dos: all done + full coverage -> done; any progress or partial done -> partly; all open -> open.
export function computeDerivedWishStatus(
  allLinked: readonly Pick<LinkedTodoSummary, "status" | "coverage">[],
): ActiveWishStatus | null {
  // A parked to-do is set aside, so it neither advances nor holds back its wish.
  const linkedTodos = allLinked.filter((todo) => todo.status !== "parked");
  if (linkedTodos.length === 0) return null;
  if (linkedTodos.every((todo) => todo.status === "done")) {
    return linkedTodos.some((todo) => todo.coverage === "partial") ? "partly" : "done";
  }
  if (linkedTodos.some((todo) => todo.status === "done" || todo.status === "partly")) {
    return "partly";
  }
  return "open";
}

// Computes effective wish status: falls back to wish's own status when unlinked; manual override or explicit done on wish wins over derived status.
export function computeEffectiveWishStatus(
  wishStatus: WishStatus,
  derivedStatus: ActiveWishStatus | null,
  hasManualOverride = false,
): ActiveWishStatus {
  const own: ActiveWishStatus = wishStatus === "none" ? "open" : wishStatus;
  if (derivedStatus === null) return own;
  if (hasManualOverride) return own;
  if (wishStatus === "done" || wishStatus === "parked") return wishStatus;
  return derivedStatus;
}

function plain(nodes: Inline[]): string {
  return nodes.map((node) => {
    if (node.type === "text" || node.type === "inlineCode") return node.value;
    return "children" in node ? plain(node.children) : "";
  }).join("");
}

function statusText(nodes: Inline[]): string {
  return nodes.map((node) => {
    if (node.type === "text") return node.value;
    if (node.type === "html" && isPaMarkerComment(node.value)) return "";
    if (node.type === "emphasis" || node.type === "strong") return statusText(node.children);
    if (node.type === "break") return "\n";
    return node.position && node.position.start.line !== node.position.end.line ? "\uFFFC\n" : "\uFFFC";
  }).join("");
}

const V2_THREAD_LINK = /^t3-thread:\/\/v2\/([\w-]{1,200})\/([\w:-]{1,200})$/;
const HOSTED_THREAD_LINK = /^https:\/\/app\.t3\.codes\/threads\/[\w-]{1,200}\/((?:[\w-]|%3[Aa]){1,200})$/;
const MEETING_LINK = /^pa-meeting:\/\/(\d{1,20})$/;
const THREAD_ID = /^[\w-]+(?::[\w-]+)*$/;
const T3_REFERENCE = /^(?:t3(?:-thread)?:|pa-meeting:\/\/|https?:\/\/app\.t3\.codes(?::\d+)?\/threads(?:[/?#]|$))/i;
const decodeId = (segment: string) => segment.replace(/%3a/gi, ":");

function threadSource(node: Link, explicit: boolean): Source | null {
  const { url } = node;
  const meeting = MEETING_LINK.exec(url);
  if (meeting) {
    const title = plain(node.children).trim();
    return { threadId: `meeting:${meeting[1]}`, title: title || null, link: url };
  }
  const isReference = T3_REFERENCE.test(url);
  if (!explicit && !isReference) return null;
  const v2 = V2_THREAD_LINK.exec(url);
  const hosted = HOSTED_THREAD_LINK.exec(url);
  const candidate = isReference ? url.split(/[?#]/, 1)[0]?.split("/").at(-1) : undefined;
  const id = decodeId(v2?.[2] ?? hosted?.[1] ?? candidate ?? "");
  const threadId = id.length <= 200 && THREAD_ID.test(id) ? id : "";
  const title = plain(node.children).trim();
  const link = !threadId ? null : v2 ? `https://app.t3.codes/threads/${v2[1]}/${encodeURIComponent(threadId)}` : hosted ? url : null;
  return { threadId, title: title || null, link };
}

function collectSources(nodes: Inline[], explicit: boolean, out: Source[], seen: Set<string>): void {
  for (const node of nodes) {
    if (node.type === "link") {
      const source = threadSource(node, explicit);
      if (source) {
        const key = source.link ?? `${source.threadId}\0${source.title ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(source);
        }
      }
    } else if ("children" in node) {
      collectSources(node.children, explicit, out, seen);
    }
  }
}

function collectBlockSources(blocks: Block[], out: Source[], seen: Set<string>): void {
  for (const block of blocks) {
    if (block.type === "paragraph") {
      collectSources(block.children, false, out, seen);
    } else if (block.type === "list") {
      for (const item of block.children) collectBlockSources(item.children, out, seen);
    } else if (block.type === "blockquote") {
      collectBlockSources(block.children, out, seen);
    }
  }
}

function sourceLine(nodes: Inline[]): Source | null {
  const [lead, link, ...rest] = nodes;
  if (lead?.type !== "text" || !/^\s*From\s+$/i.test(lead.value) || link?.type !== "link") return null;
  if (rest.some((node) => node.type !== "text" || !/^\s*[.:;,]?\s*$/.test(node.value))) return null;
  return threadSource(link, true);
}

const GFM_BOX = /^\[([ /xX-])\]\s+/;

// Parses wish status into the 4 active statuses (open, partly, done, parked) or none; legacy reopened (🔁) maps to open.
function wishStatus(nodes: Inline[]): WishStatus {
  const line = statusText(nodes).split("\n", 1)[0]?.trim() ?? "";
  const gfm = GFM_BOX.exec(line);
  if (gfm) {
    return gfm[1] === "x" || gfm[1] === "X" ? "done" : gfm[1] === "/" ? "partly" : gfm[1] === "-" ? "parked" : "open";
  }
  const leading = /^[✅🟡⬜⏸🔁]/u.exec(line)?.[0];
  if (leading === "✅" && (/\s🔁\uFE0F?$/u.test(line) || /[.!?;:]\s+🔁\uFE0F?(?=\s)/u.test(line))) return "open";
  return leading === "✅" ? "done" : leading === "🟡" ? "partly" : leading === "⏸" ? "parked" : leading === "⬜" || leading === "🔁" ? "open" : "none";
}

const CHANGES = new Map<string, Change>([
  ["app ui", "app"], ["app", "app"], ["backend", "backend"], ["both", "both"], ["app ui + backend", "both"], ["app + backend", "both"], ["ui + backend", "both"],
]);
const SCORE = /^(?:10(?:\.0)?|\d(?:\.\d)?|[–—-])$/;
const ROUND = /^r([1-9]\d*)\s+(.+)$/i;
const MEMBER = /^\p{L}[\p{L}\p{N} .-]*$/u;
export const SUB_BULLET = /^([ \t]+[-*+][ \t]+)(.*)$/;
const NOTE_SUB_BULLET = /^[ \t]+[-*+][ \t]+Note:[ \t]+(.+)$/i;

export type HtmlCommentSpan = { line: number; endCol: number; value: string };

export function collectHtmlComments(nodes: Inline[], out: HtmlCommentSpan[]): void {
  for (const node of nodes) {
    if (node.type === "html" && node.position?.start?.line !== undefined && node.position?.end?.column !== undefined) {
      out.push({ line: node.position.start.line, endCol: node.position.end.column, value: node.value });
    } else if ("children" in node) {
      collectHtmlComments(node.children, out);
    }
  }
}

// Reads exactly `Opus / Sol / Gemini r1 6/5/5 · r2 9.5/9.5/– (note)` or `none`; any other shape stays a detail.
export function parseCouncil(value: string): Council | "none" | null {
  if (/^(?:none|not reviewed)$/i.test(value)) return "none";
  const note = /\s+\(([^()]+)\)$/.exec(value);
  const body = note ? value.slice(0, note.index) : value;
  const split = /\s+(?=r\d+\s)/i.exec(body);
  if (!split) return null;
  const members = body.slice(0, split.index).split("/").map((member) => member.trim());
  if (!members.every((member) => MEMBER.test(member))) return null;
  const rounds = [];
  for (const [index, text] of body.slice(split.index).trim().split(/\s*·\s*/).entries()) {
    const [, round, list = ""] = ROUND.exec(text) ?? [];
    const scores = list.split("/").map((score) => score.trim());
    if (Number(round) !== index + 1 || scores.length !== members.length || !scores.every((score) => SCORE.test(score))) return null;
    rounds.push({ round: index + 1, scores: scores.map((score) => (/\d/.test(score) ? Number(score) : null)) });
  }
  return { members, rounds, note: note?.[1]?.trim() ?? null };
}

// Strips up to `indent` columns of leading whitespace, counting tabs to multiples of 4.
function dedent(line: string, indent: number): { text: string; column: number } {
  let column = 0;
  let index = 0;
  while (column < indent && (line[index] === " " || line[index] === "\t")) {
    column = line[index] === "\t" ? column + 4 - (column % 4) : column + 1;
    index++;
  }
  return { text: " ".repeat(Math.max(0, column - indent)) + line.slice(index), column };
}

// Links (bare ones too), images and code would be lost if the line became a label, so such lines stay details.
const textOnly = (nodes: Inline[]): boolean =>
  nodes.every((node) => (node.type === "text" && !/https?:\/\/|www\./i.test(node.value)) || ((node.type === "emphasis" || node.type === "strong") && textOnly(node.children)));

type Item = Extract<Block, { type: "list" }>["children"][number];

// Extracts `Change:`, `Council:`, and `Note:` sub-bullets of a wish and returns their line numbers to exclude from `detailMd`.
function reviewAndNoteOf(
  details: Item["children"],
  rawLines: readonly string[],
): { review: Review | null; note: string | null; lines: Set<number> } {
  const review: Review = { change: null, council: null };
  let hasReview = false;
  let note: string | null = null;
  const lines = new Set<number>();
  for (const block of details) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      const [first] = item.children;
      if (!item.position || item.children.length > 1 || first?.type !== "paragraph") continue;
      if (note === null && item.position.start.line === item.position.end.line) {
        const rawLine = rawLines[item.position.start.line - 1] ?? "";
        const noteMatch = NOTE_SUB_BULLET.exec(rawLine);
        if (noteMatch?.[1]?.trim()) {
          note = noteMatch[1].trim();
          lines.add(item.position.start.line);
          continue;
        }
      }
      const match = textOnly(first.children) ? /^(change|council)\s*:\s*(.+?)\.?$/i.exec(plain(first.children).trim()) : null;
      if (!match?.[2]) continue;
      const [, key = "", value] = match;
      if (key.toLowerCase() === "change") {
        const change = CHANGES.get(value.toLowerCase());
        if (!change || review.change) continue;
        review.change = change;
        hasReview = true;
      } else {
        const parsed = parseCouncil(value);
        if (!parsed || review.council) continue;
        review.council = parsed;
        hasReview = true;
      }
      for (let line = item.position.start.line; line <= item.position.end.line; line++) lines.add(line);
    }
  }
  return { review: hasReview ? review : null, note, lines };
}

export type ParsedSubBullet = {
  line: number;
  text: string;
  prefix: string;
  parsed: ParsedTrailingMarker;
};

export type SubBulletInspection =
  | { status: "editable"; item: ParsedSubBullet }
  | { status: "unsupported" };

// Inspects a wish's direct child lists for review/note lines and plain single-line editable sub-bullets.
export function inspectWishSubBullets(
  details: Item["children"],
  rawLines: readonly string[],
): {
  review: Review | null;
  note: string | null;
  lines: Set<number>;
  subBullets: Map<number, SubBulletInspection>;
  subItems: WishSubItem[];
} {
  const { review, note, lines } = reviewAndNoteOf(details, rawLines);
  const subBullets = new Map<number, SubBulletInspection>();
  const subItems: WishSubItem[] = [];
  for (const block of details) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      const startLine = item.position?.start.line;
      const endLine = item.position?.end.line;
      if (startLine === undefined || endLine === undefined) continue;
      if (block.ordered) {
        subBullets.set(startLine, { status: "unsupported" });
        continue;
      }
      const [first] = item.children;
      if (
        startLine !== endLine ||
        item.children.length !== 1 ||
        first?.type !== "paragraph" ||
        first.position?.start.line !== startLine ||
        first.position?.end.line !== startLine
      ) {
        subBullets.set(startLine, { status: "unsupported" });
        continue;
      }
      const rawLine = rawLines[startLine - 1] ?? "";
      if (lines.has(startLine) || Boolean(NOTE_SUB_BULLET.exec(rawLine)?.[1]?.trim())) {
        subBullets.set(startLine, { status: "unsupported" });
        continue;
      }
      const match = SUB_BULLET.exec(rawLine);
      if (!match) {
        subBullets.set(startLine, { status: "unsupported" });
        continue;
      }
      const [, prefix = "", rest = ""] = match;
      let parsed = parseTrailingMarker(rest);
      if (parsed.marker) {
        const htmlComments: HtmlCommentSpan[] = [];
        collectHtmlComments(first.children, htmlComments);
        const markerIdx = rawLine.lastIndexOf(parsed.marker.raw);
        const expectedEndCol = markerIdx >= 0 ? markerIdx + parsed.marker.raw.length + 1 : -1;
        const authenticated = htmlComments.some(
          (span) => span.line === startLine && span.value === parsed.marker!.raw && span.endCol === expectedEndCol,
        );
        if (!authenticated) {
          parsed = { text: rest.trim(), bodyBeforeMarker: rest, marker: null, leadingSpaces: "", trailingSpaces: "", markerSuffix: "" };
        }
      }
      if (!parsed.text || isPaMarkerComment(parsed.text)) {
        subBullets.set(startLine, { status: "unsupported" });
        continue;
      }
      subBullets.set(startLine, { status: "editable", item: { line: startLine, text: parsed.text, prefix, parsed } });
      subItems.push({ line: startLine, text: parsed.text });
    }
  }
  return { review, note, lines, subBullets, subItems };
}

const WAITING = /^waiting on (?:the user|you)\b/i;

export function parseWishes(markdown: string): WishesModel {
  const sourceText = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const model = emptyWishes();
  const blocks = fromMarkdown(sourceText).children;
  let title = "Chat wishes";
  let headingLine = 0;
  let waitingDepth = 0;
  let source: Source | null = null;
  let section: Section | undefined;
  let documentHeading = false;
  const rawLines = sourceText.split(/\r\n|\r|\n/);

  function slice(start: number, end: number, indent: number): string {
    const lines = sourceText.slice(start, end).split(/\r?\n/);
    return lines.map((line, index) => index && line.startsWith(" ".repeat(indent)) ? line.slice(indent) : line).join("\n").trim();
  }

  // Details without the skipped lines, dedented by the first line that remains.
  function detailText(from: number, end: number, skip: Set<number>): string {
    const lines = rawLines.slice(from - 1, end).filter((_, index) => !skip.has(from + index));
    const indent = dedent(lines.find((line) => line.trim()) ?? "", Infinity).column;
    return lines.map((line) => dedent(line, indent).text).join("\n").trim();
  }

  const seenIds = new Set<string>();

  function add(
    paragraph: Paragraph,
    detailMd: string | null,
    review: Review | null = null,
    note: string | null = null,
    details: Item["children"] = [],
    subItems: WishSubItem[] = [],
  ): void {
    const position = paragraph.position;
    if (!position) return;
    const htmlComments: HtmlCommentSpan[] = [];
    collectHtmlComments(paragraph.children, htmlComments);
    const rawSliced = slice(position.start.offset ?? 0, position.end.offset ?? 0, position.start.column - 1);
    const slicedLines = rawSliced.split("\n");
    let markerId: string | null = null;
    let markerOnHeadline = false;
    let mergedIds: string[] = [];
    let snoozedUntil: string | null = null;
    let waitingOverride: boolean | undefined;
    let waitingOn: string | undefined;
    let category: ItemCategory | null = null;
    const stripped = slicedLines.map((lineText, idx) => {
      const parsed = parseTrailingMarker(lineText);
      if (!parsed.marker) return lineText;
      const lineNum = position.start.line + idx;
      const rawLine = rawLines[lineNum - 1] ?? "";
      const markerIdx = rawLine.lastIndexOf(parsed.marker.raw);
      const expectedEndCol = markerIdx >= 0 ? markerIdx + parsed.marker.raw.length + 1 : -1;
      const matched = htmlComments.some(
        (span) => span.line === lineNum && span.value === parsed.marker!.raw && span.endCol === expectedEndCol,
      );
      if (!matched) return lineText;
      if (parsed.marker.id && markerId === null) {
        markerId = parsed.marker.id;
        markerOnHeadline = idx === 0;
        mergedIds = parsed.marker.extraTokens.find(t => t.startsWith("merged="))?.slice(7).split(",") ?? [];
        snoozedUntil = markerSnooze(parsed.marker);
        category = markerCategory(parsed.marker);
        waitingOverride = markerWaiting(parsed.marker);
        waitingOn = markerWaitOn(parsed.marker);
      }
      return `${parsed.bodyBeforeMarker}${parsed.trailingSpaces}`;
    }).join("\n").trim();
    const textMd = stripped
      .replace(/^\[[ /xX-]\]\s+/, "")
      .replace(/^(\*{1,2}|_{1,2})[✅🟡⬜⏸🔁\uFE0F\s]+\1\s*/u, "")
      .replace(/^[✅🟡⬜⏸🔁\uFE0F\s]+/u, "")
      .replace(/^(\*{1,2}|_{1,2})[✅🟡⬜⏸🔁\uFE0F\s]+/u, "$1");
    if (!textMd || isPaMarkerComment(textMd)) return;
    if (!section) {
      section = { id: `section-${headingLine}`, ...(waitingDepth > 0 ? { waitingSection: true } : {}), title, source, wishes: [], counts: emptyWishes().counts };
      model.sections.push(section);
    }
    const status = wishStatus(paragraph.children);
    const effectiveStatus = computeEffectiveWishStatus(status, null);
    const line = position.start.line;
    const candidateId = markerId ?? `wish-${line}`;
    const id = seenIds.has(candidateId) ? `wish:${line}` : candidateId;
    seenIds.add(id);
    const paraSources: Source[] = [];
    const seenSources = new Set<string>();
    collectSources(paragraph.children, false, paraSources, seenSources);
    const primarySource = paraSources[0] ?? source;
    const allWishSources: Source[] = [...paraSources];
    if (allWishSources.length === 0 && source) {
      const key = source.link ?? `${source.threadId}\0${source.title ?? ""}`;
      seenSources.add(key);
      allWishSources.push(source);
    }
    if (details.length > 0) collectBlockSources(details, allWishSources, seenSources);
    section.wishes.push({
      id,
      status,
      derivedStatus: null,
      effectiveStatus,
      linkedTodos: [],
      waitingOnUser: waitingOverride ?? (waitingOn === undefined && waitingDepth > 0),
      ...(waitingOn !== undefined ? { waitingOn } : {}),
      textMd,
      detailMd,
      subItems,
      ...(mergedIds.length ? { mergedIds } : {}),
      ...(!/^\s*[-*+] /.test(rawLines[line - 1] ?? "") ? { sheetOnly: true } : {}),
      ...(markerId ? { markerId, markerOnHeadline } : {}),
      ...(snoozedUntil ? { snoozedUntil } : {}),
      ...(category ? { category } : {}),
      note,
      review,
      source: primarySource,
      sources: allWishSources,
      line,
    });
    if (status !== "none") {
      section.counts[status]++;
      model.counts[status]++;
    }
  }

  for (const block of blocks) {
    if (block.type === "heading") {
      title = plain(block.children).trim();
      headingLine = block.position?.start.line ?? 0;
      section = undefined;
      source = null;
      if (waitingDepth >= block.depth) waitingDepth = 0;
      if (WAITING.test(title)) waitingDepth = block.depth;
      documentHeading = block.depth === 1 && model.sections.length === 0 && waitingDepth === 0;
    } else if (block.type === "paragraph") {
      const from = sourceLine(block.children);
      if (from) {
        source = from;
        continue;
      }
      if (!documentHeading || /^[✅🟡⬜⏸🔁]/u.test(statusText(block.children))) add(block, null);
    } else if (block.type === "list") {
      for (const item of block.children) {
        const [first, ...details] = item.children;
        if (first?.type !== "paragraph") continue;
        const start = details[0]?.position?.start;
        const end = details.at(-1)?.position?.end.line;
        const { review, note, lines, subItems } = inspectWishSubBullets(details, rawLines);
        const blank = (line: number) => /^\s*$/.test(rawLines[line - 1] ?? "x");
        // A removed run between two blank lines takes one of them along, so a loose list keeps single gaps.
        for (const runEnd of [...lines].filter((line) => !lines.has(line + 1))) {
          let runStart = runEnd;
          while (lines.has(runStart - 1)) runStart--;
          if (blank(runStart - 1) && blank(runEnd + 1)) lines.add(runEnd + 1);
        }
        const detail = start && end !== undefined ? detailText(start.line, end, lines) : "";
        add(first, detail || null, review, note, details, subItems);
      }
    }
  }
  return model;
}
