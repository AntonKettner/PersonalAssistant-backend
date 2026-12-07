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
// The parser also reads a done wish as reopened from a 🔁 at its end or after a sentence.
const REOPENED_MARKS = /\s+🔁️?$|(?<=[.!?;:])\s+🔁️?(?=\s)/gu;

function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new WishEditError("unsupported");
  return value;
}

// Line range [start, end) of the list item whose bullet is on `line`, as Markdown parses it.
function itemRange(markdown: string, line: number): [number, number] | null {
  for (const block of fromMarkdown(markdown).children) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      if (item.position?.start.line === line) return [line - 1, item.position.end.line];
    }
  }
  return null;
}

function findWish(markdown: string, line: number, textMd: string) {
  const wish = parseWishes(markdown).sections.flatMap((section) => section.wishes).find((item) => item.line === line);
  if (!wish || wish.textMd !== textMd) throw new WishEditError("stale");
  return wish;
}

function applyOne(markdown: string, edit: WishEdit): string {
  const lines = markdown.split("\n");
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
      if (at >= 0 && /^#{1,6}\s/.test(lines[at] ?? "")) {
        lines.splice(at, 0, "## Wishes", "", `- ${text}`, "");
        return lines.join("\n");
      }
      const body = markdown.replace(/\n*$/, "");
      return `${body}${body ? "\n\n" : ""}## Wishes\n\n- ${text}\n`;
    }
    const range = itemRange(markdown, last.line);
    const prefix = BULLET.exec(lines[last.line - 1] ?? "")?.[1];
    if (!range || !prefix) throw new WishEditError("unsupported");
    lines.splice(range[1], 0, `${prefix}${text}`);
    return lines.join("\n");
  }
  const wish = findWish(markdown, edit.line, edit.textMd);
  const range = itemRange(markdown, edit.line);
  const match = BULLET.exec(lines[edit.line - 1] ?? "");
  if (!range || !match) throw new WishEditError("unsupported");
  if (edit.type === "delete") {
    lines.splice(range[0], range[1] - range[0]);
    return lines.join("\n");
  }
  const [, prefix = "- ", rest = ""] = match;
  if (/^(\*{1,2}|_{1,2})[✅🟡⬜🔁]/u.test(rest)) throw new WishEditError("unsupported");
  const parsed = parseTrailingMarker(rest);
  const marker = parsed.marker ? parsed.markerSuffix.trimEnd() : "";
  // The text field shows the wish's first paragraph, so only a one-line paragraph is rewritten.
  if (edit.text !== undefined && parsed.bodyBeforeMarker.trim() !== edit.textMd.trim()) throw new WishEditError("unsupported");
  const status = edit.status ?? wish.status;
  const body = edit.text === undefined
    ? (edit.status ? parsed.bodyBeforeMarker.replace(REOPENED_MARKS, "") : parsed.bodyBeforeMarker)
    : oneLine(edit.text).replace(REOPENED_MARKS, "");
  lines[edit.line - 1] = status === "none" ? `${prefix}${body}${marker}` : `${prefix}${MARKERS[status]} ${body}${marker}`;
  return lines.join("\n");
}

// An edit names its wish by line and current text; the caller also checks the file revision it was made against.
export const applyWishEdit = applyOne;
