import { fromMarkdown } from "mdast-util-from-markdown";
import { parseWishes, type Wish } from "../automations/wishesMarkdown";
import { parseTodoLines } from "../todos/parser";
import { formatPaMarker, markerWaiting, generateItemId, parseTrailingMarker, waitOnTokenValue } from "./markers";
import { inFileStyle, SheetWriteError } from "./sheetFile";
import { editableText, MAX_BYTES, todoWaitOn } from "../todos/todos";

export type MergeSelection = { lines: number[]; title?: string };
export function validMergeTitle(title: unknown): title is string {
  return (
    typeof title === "string" &&
    title.length > 0 &&
    title.length <= 400 &&
    title === title.trim() &&
    !/[<>\r\n\0\u2028\u2029\uFFFD]/u.test(title) &&
    !/^(?:[-*+•]|\d+[.)])(?:\s|$)|^\[[ xX\/\-]\]|^[✅🟡⬜⏸🔁]/u.test(title)
  );
}
const unique = <T>(values: T[]) => [...new Set(values)];
function refuse(): never {
  throw new SheetWriteError("unparseable");
}

// Ignore aliases that are live again (e.g. after a manual restore) or claimed by two rows.
export function wishAliases(wishes: Wish[]) {
  const claimed = new Map<string, string>();
  const live = new Set(wishes.map((w) => w.id));
  for (const wish of wishes) {
    for (const id of wish.mergedIds ?? []) {
      if (!live.has(id)) claimed.set(id, claimed.has(id) ? "" : wish.id);
    }
  }
  return new Map([...claimed].filter(([, id]) => id));
}

const glyph = { open: "⬜", partly: "🟡", done: "✅", parked: "⏸️" };
const box = { open: "[ ]", partly: "[/]", done: "[x]", parked: "[-]" };

// Derive every marker from disk at the checked revision.
export function mergeItems(
  existing: string,
  kind: "wishes" | "todos",
  selection: MergeSelection,
): string {
  if (selection.title !== undefined && !validMergeTitle(selection.title))
    refuse();
  const text = existing.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const wishes = kind === "wishes";
  const parse = (input: string) =>
    wishes
      ? parseWishes(input).sections.flatMap((s) =>
          s.wishes.map((w) => ({
            line: w.line,
            title: w.textMd,
            status: w.status === "none" ? ("open" as const) : w.status,
            source: w.source,
            id: w.markerId,
            waiting: w.waitingOnUser,
            waitOn: w.waitingOn,
          })),
        )
      : parseTodoLines(input, "Todos file").tasks.map((t) => ({
          line: t.line,
          title: t.text,
          status: t.status,
          source: null,
          id: t.marker?.id,
          waiting: markerWaiting(t.marker) ?? false,
          waitOn: todoWaitOn(t.marker, t.text),
        }));
  const items = parse(text);
  // Moving an unmarked wish would retarget links to its line-based fallback ID.
  if (wishes && items.some((item) => !item.id)) refuse();
  const blocks = new Map<number, number>();
  for (const block of fromMarkdown(text).children) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      if (
        item.position &&
        item.children[0]?.position?.end.line === item.position.start.line
      )
        blocks.set(item.position.start.line, item.position.end.line);
    }
  }
  const selected = new Set(selection.lines);
  if (selected.size < 2 || selected.size !== selection.lines.length) refuse();
  const rows = selection.lines.map((line) => {
    const item = items.find((row) => row.line === line) ?? refuse();
    const end = blocks.get(line) ?? refuse();
    const raw = lines[line - 1]!;
    const marker = parseTrailingMarker(raw).marker;
    if (
      !/^[-*+] /.test(raw) ||
      !item.title ||
      item.title.includes("\n") ||
      (marker?.id ?? null) !== (item.id ?? null) ||
      (marker?.id && items.filter((i) => i.id === marker.id).length !== 1) ||
      item.title.includes("<!--")
    )
      refuse();
    const details = lines.slice(line, end);
    if (
      details.some(
        (d) =>
          !/^  [-*+] \S/.test(d) ||
          d.includes("<!--") ||
          (!wishes && !/^  [-*+] Note: /i.test(d)),
      )
    )
      refuse();
    return { ...item, end, marker, details };
  });
  const first = rows[0]!;
  if (rows.some((r) => r.marker?.legacy && wishes)) refuse();
  if (rows.some((r) => r.waiting !== first.waiting || r.waitOn !== first.waitOn)) refuse();
  const statuses = unique(rows.map((r) => r.status));
  const status =
    statuses.length === 1
      ? first.status
      : statuses.includes("done") || statuses.includes("partly")
        ? "partly"
        : "open";
  const originals = unique(
    rows.map((r) => r.title).filter((t) => t !== selection.title),
  );
  const byTitle = new Map<string, string>();
  for (const { title } of rows) {
    const key = title.replace(/[.!。！]$/u, "") || title;
    if (!byTitle.has(key)) byTitle.set(key, title);
  }
  const titles = [...byTitle.values()];
  const id = first.marker?.id ?? generateItemId();
  const extras = rows.flatMap((r) => r.marker?.extraTokens ?? []);
  const tokens = unique(
    extras.filter(
      (t) => !t.startsWith("merged=") && !t.startsWith("meetings=") &&
        !(t === "waiting=auto" && extras.includes("waiting=1")),
    ),
  );
  if (new Set(tokens.map((t) => t.split("=")[0])).size !== tokens.length)
    refuse();
  // Older to-dos wait in a tag in their words, which a new title may drop; the marker keeps it.
  if (first.waitOn !== undefined && !tokens.some((t) => t.startsWith("waitOn=")))
    tokens.push("waitOn=" + waitOnTokenValue(first.waitOn));
  const inherited = (key: string) =>
    extras
      .filter((t) => t.startsWith(key + "="))
      .flatMap((t) => t.slice(key.length + 1).split(","));
  const aliases = unique([
    ...inherited("merged"),
    ...rows.slice(1).flatMap((r) => (r.id ? [r.id] : [])),
  ]);
  if (!wishes && inherited("merged").length) refuse();
  if (wishes && aliases.length) tokens.push("merged=" + aliases.join(","));
  const notes = unique([
    ...rows.flatMap((r) =>
      r.marker?.noteId != null ? [String(r.marker.noteId)] : [],
    ),
    ...inherited("meetings"),
  ]);
  if (notes.length > 1) tokens.push("meetings=" + notes.slice(1).join(","));
  const wishIds = unique(rows.flatMap((r) => r.marker?.wishIds ?? []));
  if (
    wishIds.length > 20 ||
    notes.some((n) => !/^\d{1,16}$/.test(n) || !Number.isSafeInteger(Number(n)))
  )
    refuse();
  const marker = formatPaMarker(id, {
    noteId: notes.length ? Number(notes[0]) : null,
    wishIds,
    wishCoverage: rows.some((r) => r.marker?.wishCoverage === "partial")
      ? "partial"
      : "full",
    extraTokens: tokens,
  });
  const details = unique(rows.flatMap((r) => r.details));
  if (wishes) {
    for (const r of rows) {
      if (r.source && !r.source.link) refuse();
      const link = r.source?.link;
      if (
        link &&
        /^(https:\/\/app\.t3\.codes\/threads\/|pa-meeting:\/\/)\S+$/.test(
          link,
        ) &&
        !titles.some((t) => t.includes(link))
      )
        details.push(
          "  - [" +
            (r.source?.title || "↗")
              .replace(/[\\[\]]/g, "\\$&")
              .replace(/[\r\n]+/g, " ") +
            "](<" +
            link +
            ">)",
        );
    }
  }
  const body = unique(details.filter((d) => !/^  [-*+] Note: /i.test(d)));
  const noteText = unique(
    details.filter((d) => /^  [-*+] Note: /i.test(d)).map((d) => d.slice(10)),
  );
  if (selection.title && originals.length) {
    if (wishes) body.push("  - " + originals.join(" · "));
    else noteText.push(...originals);
  }
  if (noteText.length) body.push("  - Note: " + noteText.join(" · "));
  const title = selection.title ?? titles.join(" · ");
  const replacement = [
    "- " +
      (wishes && !/^[-*+] \[/.test(lines[first.line - 1]!) ? glyph : box)[
        status
      ] +
      " " +
      title +
      " " +
      marker,
    ...body,
  ];
  const finalNewline = text.endsWith("\n");
  for (const row of [...rows].sort((a, b) => b.line - a.line))
    lines.splice(
      row.line - 1,
      row.end - row.line + 1,
      ...(row === first ? replacement : []),
    );
  const next = inFileStyle(
    existing,
    lines.join("\n").replace(/\n?$/, finalNewline ? "\n" : ""),
  );
  if (!editableText(next) || Buffer.byteLength(next) > MAX_BYTES) refuse();
  const after = parse(next);
  const kept = after.find((r) => r.id === id);
  if (
    !kept ||
    kept.title !== title ||
    kept.status !== status ||
    after.length !== items.length - rows.length + 1
  )
    refuse();
  return next;
}
