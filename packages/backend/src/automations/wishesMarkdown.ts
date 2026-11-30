import { fromMarkdown } from "mdast-util-from-markdown";

type Block = ReturnType<typeof fromMarkdown>["children"][number];
type Paragraph = Extract<Block, { type: "paragraph" }>;
type Inline = Paragraph["children"][number];
type Link = Extract<Inline, { type: "link" }>;

export type WishStatus = "open" | "partly" | "done" | "reopened" | "none";
type Counts = Record<WishStatus, number>;
type Source = { threadId: string; title: string | null; link: string | null };
type Wish = { id: string; status: WishStatus; waitingOnUser: boolean; textMd: string; detailMd: string | null; source: Source | null; line: number };
type Section = { id: string; title: string; source: Source | null; wishes: Wish[]; counts: Counts };
export type WishesModel = { sections: Section[]; counts: Counts };

export const emptyWishes = (): WishesModel => ({ sections: [], counts: { open: 0, partly: 0, done: 0, reopened: 0, none: 0 } });

function plain(nodes: Inline[]): string {
  return nodes.map((node) => {
    if (node.type === "text" || node.type === "inlineCode") return node.value;
    return "children" in node ? plain(node.children) : "";
  }).join("");
}

function statusText(nodes: Inline[]): string {
  return nodes.map((node) => {
    if (node.type === "text") return node.value;
    if (node.type === "emphasis" || node.type === "strong") return statusText(node.children);
    if (node.type === "break") return "\n";
    return node.position && node.position.start.line !== node.position.end.line ? "\uFFFC\n" : "\uFFFC";
  }).join("");
}

const V2_THREAD_LINK = /^t3-thread:\/\/v2\/([\w-]{1,200})\/([\w:-]{1,200})$/;
const HOSTED_THREAD_LINK = /^https:\/\/app\.t3\.codes\/threads\/[\w-]{1,200}\/((?:[\w-]|%3[Aa]){1,200})$/;
const THREAD_ID = /^[\w-]+(?::[\w-]+)*$/;
const T3_REFERENCE = /^(?:t3(?:-thread)?:|https?:\/\/app\.t3\.codes(?::\d+)?\/threads(?:[/?#]|$))/i;
const decodeId = (segment: string) => segment.replace(/%3a/gi, ":");

function threadSource(node: Link, explicit: boolean): Source | null {
  const { url } = node;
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

function firstSource(nodes: Inline[], explicit = false): Source | null {
  for (const node of nodes) {
    const source = node.type === "link" ? threadSource(node, explicit) : "children" in node ? firstSource(node.children, explicit) : null;
    if (source) return source;
  }
  return null;
}

function sourceLine(nodes: Inline[]): Source | null {
  const [lead, link, ...rest] = nodes;
  if (lead?.type !== "text" || !/^\s*From\s+$/i.test(lead.value) || link?.type !== "link") return null;
  if (rest.some((node) => node.type !== "text" || !/^\s*[.:;,]?\s*$/.test(node.value))) return null;
  return threadSource(link, true);
}

function wishStatus(nodes: Inline[]): WishStatus {
  const line = statusText(nodes).split("\n", 1)[0]?.trim() ?? "";
  const leading = /^[✅🟡⬜🔁]/u.exec(line)?.[0];
  if (leading === "✅" && /(?:\s🔁\uFE0F?$|[.!?;:]\s+🔁\uFE0F?(?=\s))/u.test(line)) return "reopened";
  return leading === "✅" ? "done" : leading === "🟡" ? "partly" : leading === "⬜" ? "open" : leading === "🔁" ? "reopened" : "none";
}

const WAITING = /^waiting on (?:the user|you)\b/i;

export function parseWishes(markdown: string): WishesModel {
  const model = emptyWishes();
  const blocks = fromMarkdown(markdown).children;
  let title = "Chat wishes";
  let headingLine = 0;
  let waitingDepth = 0;
  let source: Source | null = null;
  let section: Section | undefined;
  let documentHeading = false;

  function slice(start: number, end: number, indent: number): string {
    const lines = markdown.slice(start, end).split("\n");
    return lines.map((line, index) => index && line.startsWith(" ".repeat(indent)) ? line.slice(indent) : line).join("\n").trim();
  }

  function add(paragraph: Paragraph, detailMd: string | null): void {
    const position = paragraph.position;
    if (!position) return;
    const textMd = slice(position.start.offset ?? 0, position.end.offset ?? 0, position.start.column - 1)
      .replace(/^(\*{1,2}|_{1,2})[✅🟡⬜🔁\uFE0F\s]+\1\s*/u, "")
      .replace(/^[✅🟡⬜🔁\uFE0F\s]+/u, "").replace(/^(\*{1,2}|_{1,2})[✅🟡⬜🔁\uFE0F\s]+/u, "$1");
    if (!textMd) return;
    if (!section) {
      section = { id: `section-${headingLine}`, title, source, wishes: [], counts: emptyWishes().counts };
      model.sections.push(section);
    }
    const status = wishStatus(paragraph.children);
    const line = position.start.line;
    section.wishes.push({ id: `wish-${line}`, status, waitingOnUser: waitingDepth > 0, textMd, detailMd, source: firstSource(paragraph.children) ?? source, line });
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
      if (!documentHeading || /^[✅🟡⬜🔁]/u.test(statusText(block.children))) add(block, null);
    } else if (block.type === "list") {
      for (const item of block.children) {
        const [first, ...details] = item.children;
        if (first?.type !== "paragraph") continue;
        const start = details[0]?.position?.start;
        const end = details.at(-1)?.position?.end.offset;
        add(first, start?.offset !== undefined && end !== undefined ? slice(start.offset, end, start.column - 1) : null);
      }
    }
  }
  return model;
}
