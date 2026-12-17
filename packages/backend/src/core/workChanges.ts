import { parseWishes } from "../automations/wishesMarkdown";
import { parseTodoLines, sectionHeadings } from "../todos/parser";
import type { FieldChange } from "./activityLog";
import { generateItemId, legacyWaitOn, markerCategory, markerWaiting, markerWaitOn, markerSnooze, parseTrailingMarker, withoutLegacyWaitOn } from "./markers";
import { deletedLines, originalOwners, type OwnerMatcher, pairSheetItems, SheetWriteError } from "./sheetFile";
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
  waiting: string | null;
  waitOn: string | null;
  snooze: string | null;
  links?: string | null;
  coverage?: string | null;
  parent?: string | null;
  parentLine?: number;
  noteId?: number;
};

function rows(kind: "wish" | "todo", text: string): Row[] {
  if (kind === "wish") return parseWishes(text).sections.flatMap(section => section.wishes.map(w => ({
    id: w.markerId ?? null, line: w.line, text: w.textMd, status: w.status, note: w.note,
    waiting: w.waitingOnUser ? "1" : null, waitOn: w.waitingOn ?? null, details: w.detailMd, heading: section.title || null, category: w.category ?? null, snooze: w.snoozedUntil ?? null,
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
      details: details || null, heading: headings[h]?.title || null, parent, parentLine: parents.at(-2)?.line,
      waiting: markerWaiting(t.marker) ? "1" : null, waitOn: markerWaitOn(t.marker) ?? legacyWaitOn(t.text) ?? null, category: markerCategory(t.marker), snooze: markerSnooze(t.marker),
      links, coverage: links ? t.marker?.wishCoverage : null, noteId: t.marker?.noteId ?? undefined,
    };
  });
}

export type WorkChange = {
  itemId: string;
  action: "add" | "delete" | "set" | "meta" | "restore";
  text: string;
  status?: string;
  noteId?: number;
  changes: FieldChange[];
  relatedWishIds?: string[];
  /** On a delete: the whole lines it took out, which only an exact restore may put back. */
  run?: string[];
};

// Match before stamping, then take identities and values from the actual saved file.
export function workChanges(kind: "wish" | "todo", before: string, after: string, options: {
  submitted?: string;
  isIndexedOwner?: OwnerMatcher;
  op?: SheetOperation;
  target?: { type: "add"; line?: number } | { type: "delete" | "set"; line: number };
} = {}): WorkChange[] {
  const old = rows(kind, before);
  const saved = rows(kind, after);
  const draft = options.submitted === undefined || options.submitted === after ? saved : rows(kind, options.submitted);
  // Stamping can rekey duplicates, but must never shift which line owns a history entry.
  if (draft !== saved && (draft.length !== saved.length || draft.some((row, i) => row.line !== saved[i]!.line))) {
    throw new SheetWriteError("unparseable");
  }
  const { pairOf, taken, beforeIds } = pairSheetItems(old, draft);
  // Rekeying a parent does not move its children.
  if (kind === "todo") {
    const ids = new Map<number, string>();
    saved.forEach((row, i) => {
      const match = pairOf.get(i);
      const oldLine = options.target ? row.line : match === undefined ? undefined : old[match]!.line;
      if (oldLine && row.id) ids.set(oldLine, row.id);
    });
    for (const row of old) if (row.parentLine) row.parent = ids.get(row.parentLine) ?? row.parent;
  }
  const live = new Map<string, number>();
  for (const row of saved) if (row.id) live.set(row.id, (live.get(row.id) ?? 0) + 1);
  const owners = taken.size < old.length || options.target?.type === "delete"
    ? originalOwners(old, beforeIds, options.isIndexedOwner) : undefined;
  const op = options.op;
  const selected = op && "lines" in op ? op.lines.map(line => old.find(r => r.line === line)?.id) : undefined;
  const moved = op && "action" in op && op.action === "move" ? op.id : undefined;
  const restored = op && "action" in op && op.action === "restore" ? new Set(op.run.flatMap(line => parseTrailingMarker(line).marker?.id ?? [])) : undefined;
  const removed = deletedLines(before, after);
  const runOf = (line: number) => removed && line > removed.at && line <= removed.at + removed.run.length ? removed.run : undefined;
  const out: WorkChange[] = [];
  function record(a: Row | undefined, b: Row | undefined, moved = false) {
    const row = b ?? a!;
    if (b && (!b.id || live.get(b.id) !== 1)) return;
    const owner = row.id ? owners?.get(row.id) : undefined;
    const itemId = row.id && (b || (!live.has(row.id) && (owner === undefined || old[owner] === row)))
      ? row.id : "deleted-" + generateItemId();
    const changes: FieldChange[] = [];
    for (const field of ["text", "status", "note", "details", "category", "waiting", "waitOn", "snooze", "links", "coverage", "heading", "parent"] as const) {
      const prev = a?.[field] ?? null;
      const next = b?.[field] ?? null;
      if (prev !== next) changes.push({ field, before: prev, after: next });
    }
    if (moved && a!.line !== b!.line) changes.push({ field: "order", before: String(a!.line), after: String(b!.line) });
    if (selected?.[0] && row.id && selected.includes(row.id)) {
      changes.push({ field: "merge", before: selected.join(","), after: selected[0] });
    }
    if (!changes.length || (b?.id && options.isIndexedOwner?.(b.id, b.text) === "other_file")) return;
    // Retiring an older `[waiting on …]` tag into the marker stays a metadata edit.
    const retiredTag = (c: FieldChange) => c.field === "text" && c.before !== null && legacyWaitOn(c.before) !== undefined
      && withoutLegacyWaitOn(c.before) === c.after;
    const metadata = changes.every(c => ["snooze", "waiting", "waitOn", "category", "order", "heading", "parent"].includes(c.field) || retiredTag(c));
    const related = new Set([...(a?.links?.split(",") ?? []), ...(b?.links?.split(",") ?? [])]);
    const relatedWishIds = [...related].filter(id => a?.coverage !== b?.coverage ||
      Boolean(a?.links?.split(",").includes(id)) !== Boolean(b?.links?.split(",").includes(id)));
    out.push({
      ...(relatedWishIds.length ? { relatedWishIds } : {}),
      itemId, text: row.text,
      action: !a ? (b?.id && restored?.has(b.id) ? "restore" : "add") : !b ? "delete" : metadata ? "meta" : "set",
      ...(!b && runOf(a!.line) ? { run: runOf(a!.line) } : {}),
      ...(b && b.status !== a?.status ? { status: b.status } : {}),
      ...(b?.noteId ? { noteId: b.noteId } : {}), changes,
    });
  }
  const target = options.target;
  if (target) {
    if (target.type === "add") record(undefined, target.line ? saved.find(r => r.line === target.line) : saved.at(-1));
    else record(old.find(r => r.line === target.line), target.type === "delete" ? undefined : saved.find(r => r.line === target.line));
    return out;
  }
  old.forEach((a, i) => { if (!taken.has(i)) record(a, undefined); });
  const order = saved.flatMap((row, i) => {
    const index = pairOf.get(i);
    return index === undefined ? [] : [{ index, fixed: old[index]!.line === row.line }];
  });
  const kept = inPlace(order);
  let rank = 0;
  saved.forEach((b, i) => {
    const index = pairOf.get(i);
    const shifted = index !== undefined && !kept.has(rank++);
    record(index === undefined ? undefined : old[index], b, moved ? index !== undefined && b.id === moved : shifted);
  });
  return out;
}

// Keep a longest increasing subsequence anchored at rows still on their original lines.
function inPlace(order: { index: number; fixed: boolean }[]): Set<number> {
  if (order.every(({ index }, i) => !i || order[i - 1]!.index < index)) return new Set(order.keys());
  const tails: number[] = [];
  const prev: number[] = [];
  let floor = 0;
  order.forEach(({ index, fixed }, i) => {
    if (floor && index < order[tails[floor - 1]!]!.index) return;
    let lo = floor, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (order[tails[mid]!]!.index < index) lo = mid + 1;
      else hi = mid;
    }
    prev[i] = tails[lo - 1] ?? -1;
    tails[lo] = i;
    if (fixed) floor = tails.length = lo + 1;
  });
  const kept = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i]!) kept.add(i);
  return kept;
}
