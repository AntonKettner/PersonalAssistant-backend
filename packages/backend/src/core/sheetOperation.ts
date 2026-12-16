import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { parseWishes } from "../automations/wishesMarkdown";
import { parseTodoLines } from "../todos/parser";
import { mergeItems, validMergeTitle } from "./mergeItems";
import { parseTrailingMarker } from "./markers";
import { prepareSheetText, SheetWriteError } from "./sheetFile";

const id = z.string().regex(/^[A-Za-z0-9_-]{4,32}$/);
export const SheetOperationSchema = z.union([
  z.strictObject({
    lines: z.array(z.number().int().positive()).min(2).max(50),
    title: z.string().refine(validMergeTitle).optional(),
  }),
  z.strictObject({ action: z.literal("move"), id, anchor: id, position: z.enum(["before", "after"]) }),
  z.strictObject({ action: z.literal("add_sub"), id, text: z.string().trim().min(1).max(2000).regex(/^(?!.*<!--)[^\x00-\x1f\x7f]+$/) }),
  z.strictObject({ action: z.literal("restore"), at: z.number().int().min(0), run: z.array(z.string().max(4000).regex(/^[^\r\n\x00]*$/)).min(1).max(500) }),
]);
export type SheetOperation = z.infer<typeof SheetOperationSchema>;

function refuse(): never {
  throw new SheetWriteError("unparseable");
}

// Only reorder intact top-level siblings. The Markdown parser owns the range including child notes.
export type Restorable = (id: string, run: readonly string[]) => boolean;

export function applySheetOperation(existing: string, kind: "wishes" | "todos", op: SheetOperation, restorable?: Restorable): string {
  if ("lines" in op) return mergeItems(existing, kind, op);
  const text = existing.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const wishes = (input: string) => parseWishes(input).sections.flatMap(section => section.wishes);
  const items = (input: string) => kind === "wishes"
    ? wishes(input).map(w => ({ id: w.markerId, line: w.line }))
    : parseTodoLines(input).tasks.map(t => ({ id: t.marker?.id, line: t.line }));
  const original = items(text);
  if (op.action === "restore") return restoreRun(existing, lines, op, original, items, restorable);
  const blocks = fromMarkdown(text).children.filter(b => b.type === "list" && !b.ordered);
  const resolve = (key: string) => {
    const matches = original.filter(r => r.id === key);
    if (matches.length !== 1) refuse();
    const line = matches[0]!.line;
    for (const list of blocks) {
      if (list.type !== "list") continue;
      const index = list.children.findIndex(b => b.position?.start.line === line);
      const pos = list.children[index]?.position;
      if (pos && pos.start.column === 1 && /^[-*+] /.test(lines[line - 1]!)) return { list, index, start: line - 1, end: pos.end.line };
    }
    return refuse();
  };
  const row = resolve(op.id);
  if (op.action === "add_sub") {
    if (kind !== "wishes") refuse();
    lines.splice(row.end, 0, "  - " + op.text);
  } else {
    const anchor = resolve(op.anchor);
    if (op.id === op.anchor || row.list !== anchor.list) refuse();
    const at = anchor.index + (op.position === "before" ? 0 : 1);
    const destination = at > row.index ? at - 1 : at;
    if (destination === row.index) return existing;
    const ranges = row.list.children.map(child => child.position ?? refuse());
    const blocks = ranges.map(pos => lines.slice(pos.start.line - 1, pos.end.line));
    blocks.splice(destination, 0, ...blocks.splice(row.index, 1));
    // Keep the separators in place, including blank lines in loose lists.
    for (let i = ranges.length - 1; i >= 0; i--) {
      const { start, end } = ranges[i]!;
      lines.splice(start.line - 1, end.line - start.line + 1, ...blocks[i]!);
    }
  }
  return prepareSheetText(existing, lines.join("\n"), next => {
    const parsed = items(next);
    if (parsed.length !== original.length || parsed.filter(r => r.id === op.id).length !== 1) refuse();
    if (op.action === "add_sub") {
      const wish = wishes(next).find(w => w.markerId === op.id);
      if (!wish?.subItems?.some(sub => sub.line === row.end + 1 && sub.text === op.text)) refuse();
    }
  });
}

// Puts back the lines one delete removed; only markers that delete took out of this file may return.
function restoreRun(
  existing: string,
  lines: string[],
  op: Extract<SheetOperation, { action: "restore" }>,
  original: { id?: string | null }[],
  items: (input: string) => { id?: string | null }[],
  restorable?: Restorable,
): string {
  if (op.at > lines.length) refuse();
  const ids = op.run.flatMap(line => parseTrailingMarker(line).marker?.id ?? []);
  if (ids.some(id => original.some(row => row.id === id))) refuse();
  lines.splice(op.at, 0, ...op.run);
  return prepareSheetText(existing, lines.join("\n"), next => {
    const parsed = items(next);
    if (ids.some(id => parsed.filter(row => row.id === id).length !== 1)) refuse();
  }, (id) => restorable?.(id, op.run) ?? false);
}
