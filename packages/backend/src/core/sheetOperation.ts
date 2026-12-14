import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { parseWishes } from "../automations/wishesMarkdown";
import { parseTodoLines } from "../todos/parser";
import { mergeItems, validMergeTitle } from "./mergeItems";
import { prepareSheetText, SheetWriteError } from "./sheetFile";

const id = z.string().regex(/^[A-Za-z0-9_-]{4,32}$/);
export const SheetOperationSchema = z.union([
  z.strictObject({
    lines: z.array(z.number().int().positive()).min(2).max(50),
    title: z.string().refine(validMergeTitle).optional(),
  }),
  z.strictObject({ action: z.literal("move"), id, anchor: id, position: z.enum(["before", "after"]) }),
  z.strictObject({ action: z.literal("add_sub"), id, text: z.string().trim().min(1).max(2000).regex(/^(?!.*<!--)[^\x00-\x1f\x7f]+$/) }),
]);
export type SheetOperation = z.infer<typeof SheetOperationSchema>;

function refuse(): never {
  throw new SheetWriteError("unparseable");
}

// Only reorder intact top-level siblings. The Markdown parser owns the range including child notes.
export function applySheetOperation(existing: string, kind: "wishes" | "todos", op: SheetOperation): string {
  if ("lines" in op) return mergeItems(existing, kind, op);
  const text = existing.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const wishes = (input: string) => parseWishes(input).sections.flatMap(section => section.wishes);
  const items = (input: string) => kind === "wishes"
    ? wishes(input).map(w => ({ id: w.markerId, line: w.line }))
    : parseTodoLines(input).tasks.map(t => ({ id: t.marker?.id, line: t.line }));
  const original = items(text);
  const blocks = fromMarkdown(text).children.filter(b => b.type === "list" && !b.ordered);
  const resolve = (key: string) => {
    const matches = original.filter(r => r.id === key);
    if (matches.length !== 1) refuse();
    const line = matches[0]!.line;
    for (const list of blocks) {
      if (list.type !== "list") continue;
      const pos = list.children.find(b => b.position?.start.line === line)?.position;
      if (pos && pos.start.column === 1 && /^[-*+] /.test(lines[line - 1]!)) return { list, start: line - 1, end: pos.end.line };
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
    const at = op.position === "before" ? anchor.start : anchor.end;
    if (at === row.start || at === row.end) return existing;
    const block = lines.splice(row.start, row.end - row.start);
    lines.splice(at > row.end ? at - block.length : at, 0, ...block);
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
