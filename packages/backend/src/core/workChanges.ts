import { parseWishes } from "../automations/wishesMarkdown";
import { parseTodoLines, sectionHeadings } from "../todos/parser";
import type { FieldChange } from "./activityLog";
import { generateItemId, markerCategory, markerSnooze } from "./markers";
import { pairSheetItems } from "./sheetFile";
import type { SheetOperation } from "./sheetOperation";

type Row = {
  id: string | null;
  line: number;
  text: string;
  status: string;
  note: string | null;
  details: string | null;
  heading: string | null;
  category: string | null;
  snooze: string | null;
  links?: string | null;
  coverage?: string | null;
  parent?: string | null;
  noteId?: number;
};

function rows(kind: "wish" | "todo", text: string): Row[] {
  if (kind === "wish") return parseWishes(text).sections.flatMap(section => section.wishes.map(w => ({
    id: w.markerId ?? null, line: w.line, text: w.textMd, status: w.status, note: w.note,
    details: w.detailMd, heading: section.title || null, category: w.category ?? null, snooze: w.snoozedUntil ?? null,
  })));
  const { tasks, lines } = parseTodoLines(text);
  const headings = sectionHeadings(lines);
  const parents: typeof tasks = [];
  const nested = new Map(tasks.map(t => [t.line, t.endLine]));
  let h = -1;
  return tasks.map(t => {
    while (headings[h + 1] && headings[h + 1]!.index < t.index) h++;
    while (parents.length && parents.at(-1)!.endLine < t.line) parents.pop();
    const parent = parents.at(-1)?.marker?.id ?? null;
    parents.push(t);
    const links = t.marker?.wishIds.join(",") || null;
    const detailLines: string[] = [];
    for (let line = t.line + 1; line <= t.endLine; line++) {
      const end = nested.get(line);
      if (end) line = end;
      else if (line !== t.noteLine) detailLines.push(lines[line - 1]!);
    }
    const details = detailLines.join("").trim();
    return {
      id: t.marker?.id ?? null, line: t.line, text: t.text, status: t.status, note: t.note,
      details: details || null, heading: headings[h]?.title || null, parent,
      category: markerCategory(t.marker), snooze: markerSnooze(t.marker),
      links, coverage: links ? t.marker?.wishCoverage : null, noteId: t.marker?.noteId ?? undefined,
    };
  });
}

export type WorkChange = {
  itemId: string;
  action: "add" | "delete" | "set" | "meta";
  text: string;
  status?: string;
  noteId?: number;
  changes: FieldChange[];
  relatedWishIds?: string[];
};

// Match before stamping, then take identities and values from the actual saved file.
export function workChanges(kind: "wish" | "todo", before: string, after: string, options: {
  submitted?: string;
  op?: SheetOperation;
  target?: { type: "add" } | { type: "delete" | "set"; line: number };
} = {}): WorkChange[] {
  const old = rows(kind, before);
  const saved = rows(kind, after);
  const draft = options.submitted === undefined || options.submitted === after ? saved : rows(kind, options.submitted);
  const { pairOf, taken } = pairSheetItems(old, draft);
  const op = options.op;
  const selected = op && "lines" in op ? op.lines.map(line => old.find(r => r.line === line)?.id) : undefined;
  const moved = op && "action" in op && op.action === "move" ? op.id : undefined;
  const out: WorkChange[] = [];
  function record(a: Row | undefined, b: Row | undefined, moved = false) {
    const row = b ?? a!;
    const changes: FieldChange[] = [];
    for (const field of ["text", "status", "note", "details", "category", "snooze", "links", "coverage", "heading", "parent"] as const) {
      const prev = a?.[field] ?? null;
      const next = b?.[field] ?? null;
      if (prev !== next) changes.push({ field, before: prev, after: next });
    }
    if (moved) changes.push({ field: "order", before: String(a!.line), after: String(b!.line) });
    if (selected?.[0] && row.id && selected.includes(row.id)) {
      changes.push({ field: "merge", before: selected.join(","), after: selected[0] });
    }
    if (!changes.length) return;
    const metadata = changes.every(c => ["snooze", "category", "order", "heading", "parent"].includes(c.field));
    const related = new Set([...(a?.links?.split(",") ?? []), ...(b?.links?.split(",") ?? [])]);
    const relatedWishIds = [...related].filter(id => a?.coverage !== b?.coverage ||
      Boolean(a?.links?.split(",").includes(id)) !== Boolean(b?.links?.split(",").includes(id)));
    out.push({
      ...(relatedWishIds.length ? { relatedWishIds } : {}),
      itemId: row.id ?? generateItemId(), text: row.text,
      action: !a ? "add" : !b ? "delete" : metadata ? "meta" : "set",
      ...(b && b.status !== a?.status ? { status: b.status } : {}),
      ...(b?.noteId ? { noteId: b.noteId } : {}), changes,
    });
  }
  const target = options.target;
  if (target) {
    if (target.type === "add") record(undefined, saved.at(-1));
    else record(old.find(r => r.line === target.line), target.type === "delete" ? undefined : saved.find(r => r.line === target.line));
    return out;
  }
  old.forEach((a, i) => { if (!taken.has(i)) record(a, undefined); });
  const order = saved.flatMap((_, i) => pairOf.has(i) ? [pairOf.get(i)!] : []);
  const kept = inPlace(order);
  let rank = 0;
  saved.forEach((b, i) => {
    const index = pairOf.get(i);
    const shifted = index !== undefined && !kept.has(rank++);
    record(index === undefined ? undefined : old[index], b, moved ? index !== undefined && b.id === moved : shifted);
  });
  return out;
}

// Positions on a longest increasing run of old indices stayed put; only the others moved.
function inPlace(order: number[]): Set<number> {
  const len = order.map(() => 1);
  const prev = order.map(() => -1);
  order.forEach((v, i) => {
    for (let j = 0; j < i; j++) if (order[j]! < v && len[j]! + 1 > len[i]!) [len[i], prev[i]] = [len[j]! + 1, j];
  });
  const kept = new Set<number>();
  for (let i = len.indexOf(Math.max(0, ...len)); i >= 0; i = prev[i]!) kept.add(i);
  return kept;
}
