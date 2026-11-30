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
    return " ";
  }).join("");
}

function threadSource(node: Link): Source | null {
  const id = /^(?:t3-thread:\/\/v2\/[^/?#]+\/|t3:\/\/thread\/)([\w:-]+)(?:[?#].*)?$/.exec(node.url)?.[1];
  if (!id) return null;
  const title = plain(node.children).trim();
  return { threadId: id, title: title && title !== node.url ? title : null, link: node.url };
}

function firstSource(nodes: Inline[]): Source | null {
  for (const node of nodes) {
    const source = node.type === "link" ? threadSource(node) : "children" in node ? firstSource(node.children) : null;
    if (source) return source;
  }
  return null;
}

function wishStatus(nodes: Inline[]): WishStatus {
  const text = statusText(nodes);
  if (text.includes("🔁")) return "reopened";
  const marker = text.match(/[✅🟡⬜]/u)?.[0];
  return marker === "✅" ? "done" : marker === "🟡" ? "partly" : marker === "⬜" ? "open" : "none";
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
      if (/^From\b/i.test(plain(block.children))) {
        const from = firstSource(block.children);
        if (from) {
          source = from;
          continue;
        }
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
