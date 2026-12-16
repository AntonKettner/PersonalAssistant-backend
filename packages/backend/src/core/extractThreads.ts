import { type Database } from "bun:sqlite";
import { ItemCategorySchema } from "@pa/shared";
import { z } from "zod";
import { getIndexedItem } from "./activityIndex";
import {
  ActiveWishStatusSchema,
  normalizeQuote,
  type ActiveWishStatus,
  type LogItem,
  type SourceRef,
} from "./activityLog";
import { CATEGORY_RULES } from "./categorize";
import { type DigestLookup } from "./digest";
import { sortEntriesChronologically, type InboxEntry } from "./inbox";
import { cleanItemTitle, cleanSubPoint, EXTRACTION_FIELDS, withDeadline, ITEM_TEXT_RULES } from "./itemText";
import { generateItemId } from "./markers";
import { titleKey } from "./setAside";

// Flat, nullable schema compatible with Anthropic, Codex, and Google structured-output JSON schemas.
export const ExtractedThreadItemSchema = z.object({
  kind: z.enum(["wish.add", "wish.status", "wish.detail", "todo.add", "todo.done"]),
  entryId: z.string().min(1),
  quote: z.string().min(1),
  ref: z.string().nullable(),
  id: z.string().nullable(),
  file: z.string().nullable(),
  heading: z.string().nullable(),
  text: z.string().nullable(),
  status: ActiveWishStatusSchema.nullable(),
  requester: z.string().nullable(),
  owner: z.string().nullable(),
  due: z.string().nullable(),
  waiting_for_user: z.enum(["decision", "approval", "input"]).nullable(),
  wish_ids: z.array(z.string().min(1)).nullable(),
  coverage: z.enum(["full", "partial"]).nullable(),
  category: ItemCategorySchema.nullable(),
});

export const ThreadExtractionSchema = z.object({
  items: z.array(ExtractedThreadItemSchema),
});

export type ExtractedThreadItem = z.infer<typeof ExtractedThreadItemSchema>;
export type ThreadExtraction = z.infer<typeof ThreadExtractionSchema>;

export type RejectedExtractedItem = {
  entry: InboxEntry | null;
  kind: ExtractedThreadItem["kind"];
  itemId: string | undefined;
  file: string | undefined;
  reason: string;
};

export type ValidatedSourceBatch = {
  entry: InboxEntry;
  source: SourceRef;
  items: LogItem[];
};

export type ThreadExtractionValidation = {
  batches: ValidatedSourceBatch[];
  rejected: RejectedExtractedItem[];
};

const LOCAL_REF = /^n[1-9]\d*$/;

// Builds the structured thread extraction prompt with §5 definitions and few-shot examples.
export function buildThreadExtractionPrompt(digestText: string, entries: readonly InboxEntry[]): string {
  const formattedEntries = entries.map((e) => {
    const role = e.kind === "user" ? "User message" : "Final answer (thread completed)";
    return [
      `### Entry ${e.entryId}`,
      `Time: ${e.occurredAt} | Role: ${role} | Thread: ${e.title} (${e.threadId})`,
      e.text,
    ].join("\n");
  }).join("\n\n");

  return [
    "You extract structured project updates (wishes and to-dos) from new chat thread entries.",
    "Return ONLY JSON matching the schema with an `items` array. If the entries add no new wishes, status changes, details, or to-dos, return `{\"items\": []}`.",
    "",
    "## Item definitions",
    "- **Wish** (`wish.add`, `wish.status`, `wish.detail`): an outcome someone wants, judged by looking at a result. Threads mostly yield wishes. `requester` is usually `user` (or a named participant). Valid statuses are `open`, `partly`, and `done` only.",
    "- **To-do** (`todo.add`, `todo.done`): one concrete action by one person, ticked after doing it. Emit a to-do only when the entry states a clear concrete action item, not a general product wish.",
    "- **Linking to-dos to wishes**: when a `todo.add` directly addresses one or more existing wishes in `<project_digest>` (or a wish added in this batch via local `ref`), set `wish_ids` to those wish IDs and `coverage` to `\"full\"` (completing this to-do finishes the wish) or `\"partial\"` (this to-do only covers part of the wish). Otherwise set both `wish_ids` and `coverage` to `null` (and always `null` for non-`todo.add` items).",
    "- **No progress items**: threads emit wishes and to-dos only, never progress/timeline entries.",
    "- **One statement -> one item**: never emit both a wish and a to-do for the same statement.",
    "",
    "## Strict accuracy rules",
    "1. **No duplicates**: check both open and done items in `<project_digest>`. If a wish or to-do already exists (even if worded slightly differently or marked `readonly`), do NOT add it again. Attach new details with `wish.detail` or update its status with `wish.status` instead.",
    "2. **No false done**: mark `wish.status: done` or `todo.done` ONLY when an entry explicitly confirms the work is completed/shipped/merged/fixed. Planning, discussing, starting work, or proposing a fix is NOT `done` (use `partly` or leave unchanged).",
    "3. **Placement**: put each new wish or to-do under the section heading of the destination list in `<project_digest>` (never the file's title) whose topic it belongs to. When new items share a topic no heading covers yet, start a section for them by setting `heading` to a short topic name in the list's language; a thread's subject often makes a good section. Prefer an existing heading over a new one that says nearly the same, and keep the sections few enough that the list stays easy to scan. An item that fits nowhere gets `heading: null` and lands under `## Unsorted`.",
    "4. **Local refs**: if you add a new wish and also want to attach a detail to it in the same batch, set `ref: \"n1\"` on `wish.add` and `id: \"n1\"` on `wish.detail`.",
    "5. **Verbatim quote**: every item MUST include `entryId` (from `### Entry <id>`) and `quote` — a short verbatim substring copied directly from that entry's text proving the update.",
    "6. **No engineering trail**: commits, branches, review or council rounds, check results and file names stay out of items and details; the source entry keeps them in the activity log.",
    "7. **Read-only items**: items marked `[readonly]` in `<project_digest>` have no writable ID; never emit `wish.status`, `wish.detail`, or `todo.done` for them.",
    "8. **Language**: match the existing list's language and concise style.",
    `9. **Category**: set \`category\` on every \`wish.add\` and \`todo.add\`: ${CATEGORY_RULES}. Use \`null\` only when none fits; other kinds always get \`null\`.`,
    "10. **Parked or snoozed items**: items under `## Parked or snoozed items` were set aside by the user on purpose. Never add a wish or to-do for the same outcome, never turn them into to-dos, and never re-add them.",
    "",
    "For todo.add, use owner=user when the user owns the action and a name for another owner. Never mark another owner’s task waiting_for_user.",
    EXTRACTION_FIELDS,
    ITEM_TEXT_RULES,
    "",
    "## Examples",
    "- Entry says \"Can we add keyboard navigation to the sidebar?\" and digest has heading `Navigation` with no matching wish -> `wish.add` with `heading: \"Navigation\"`, `text: \"Add keyboard navigation to the sidebar\"`, `requester: \"user\"`, `status: \"open\"`, `quote: \"add keyboard navigation to the sidebar\"`.",
    "- Entry says \"I will look into the sidebar crash tomorrow\" and digest already has `[abc12345] (open) Fix sidebar crash` -> do NOT emit `wish.add` or `wish.status: done`.",
    "- Entry says \"Merged the sidebar keyboard nav fix in commit deadbeef. Council: Opus / Sol r1 8/8 · r2 9.5/9.5\" and digest has `[abc12345] (open) Add keyboard navigation to the sidebar` -> emit only `wish.status` (`id: \"abc12345\"`, `status: \"done\"`); the commit and council scores are not a detail.",
    "- Entry says \"Installed the build with the new sidebar on Dec 8; you still need to pick the icon set\" and digest has `[abc12345] (partly) Add keyboard navigation to the sidebar` -> emit `wish.detail` (`id: \"abc12345\"`, `text: \"Installed Dec 8\"`) and `wish.detail` (`id: \"abc12345\"`, `text: \"Waiting on you: pick the icon set\"`).",
    "",
    "<project_digest>",
    digestText,
    "</project_digest>",
    "",
    "<new_entries>",
    formattedEntries,
    "</new_entries>",
  ].join("\n");
}

// Validates quote presence, item IDs, ordering timestamps, and local refs; converts to LogItems grouped by source entry.
export function validateAndConvertThreadExtraction(params: {
  db: Database;
  projectId: string;
  entries: readonly InboxEntry[];
  extraction: ThreadExtraction;
  lookup: DigestLookup;
  knownIds: Set<string>;
  nextId?: (used: ReadonlySet<string>) => string;
}): ThreadExtractionValidation {
  const { db, projectId, entries, extraction, lookup, knownIds, nextId = generateItemId } = params;
  // Sort entries chronologically (strict weak order: valid timestamps ascending, invalid last, file order breaks ties).
  const chronologicalEntries = sortEntriesChronologically(entries);
  const entryById = new Map(chronologicalEntries.map((e) => [e.entryId, e]));
  const entryOrder = new Map(chronologicalEntries.map((e, idx) => [e.entryId, idx]));
  // Quote evidence is checked strictly against entry body text, never thread titles.
  const normalizedEntryBody = new Map(chronologicalEntries.map((e) => [e.entryId, normalizeQuote(e.text)]));

  const localRefMap = new Map<string, { id: string; kind: "wish" | "todo"; file: string }>();
  const effectiveWishStatus = new Map<string, ActiveWishStatus>(lookup.wishStatusById);
  const effectiveTodoDone = new Map<string, boolean>(lookup.todoDoneById);
  const effectiveLastStatusTs = new Map<string, number>();
  const itemsByEntryId = new Map<string, LogItem[]>();
  const rejected: RejectedExtractedItem[] = [];

  const reject = (
    entry: InboxEntry | null,
    item: ExtractedThreadItem,
    reason: string,
    itemId?: string,
    file?: string,
  ) => {
    rejected.push({ entry, kind: item.kind, itemId: itemId ?? item.id ?? undefined, file, reason });
  };

  // Process items in chronological entry order so intra-batch status transitions chain `from` accurately.
  const orderedItems = extraction.items
    .map((item, idx) => ({ item, idx, order: entryOrder.get(item.entryId) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.order - b.order || a.idx - b.idx)
    .map((x) => x.item);

  const lastStatusTsFor = (itemId: string): number => {
    const cached = effectiveLastStatusTs.get(itemId);
    if (cached !== undefined) return cached;
    const indexed = getIndexedItem(db, projectId, itemId);
    const parsed = indexed?.lastStatusTs ? Date.parse(indexed.lastStatusTs) : NaN;
    if (Number.isFinite(parsed)) {
      effectiveLastStatusTs.set(itemId, parsed);
      return parsed;
    }
    return NaN;
  };

  for (const item of orderedItems) {
    const entry = entryById.get(item.entryId) ?? null;
    if (!entry) {
      reject(null, item, "invalid_entry_id");
      continue;
    }

    // Concept §3: quote must occur in the source body after normalizing whitespace and quote characters.
    const normQuote = normalizeQuote(item.quote);
    const haystack = normalizedEntryBody.get(entry.entryId) ?? "";
    if (normQuote.length < 3 || !haystack.includes(normQuote)) {
      reject(entry, item, "quote_not_found");
      continue;
    }

    const pushItem = (logItem: LogItem) => {
      const bucket = itemsByEntryId.get(entry.entryId) ?? [];
      bucket.push(logItem);
      itemsByEntryId.set(entry.entryId, bucket);
    };

    const entryTs = Date.parse(entry.occurredAt);

    if (item.kind === "wish.add") {
      const text = cleanItemTitle(item.text ?? "", [entry.title, entry.link ?? ""]);
      if (!text || text.includes("<!--")) {
        reject(entry, item, "invalid_text", undefined, lookup.wishesRelPath);
        continue;
      }
      if (lookup.setAsideTitles.has(titleKey(text))) {
        reject(entry, item, "set_aside", undefined, lookup.wishesRelPath);
        continue;
      }
      const id = nextId(knownIds);
      knownIds.add(id);
      const initialStatus = item.status ?? "open";
      effectiveWishStatus.set(id, initialStatus);
      if (Number.isFinite(entryTs)) effectiveLastStatusTs.set(id, entryTs);
      if (item.ref && LOCAL_REF.test(item.ref)) {
        localRefMap.set(item.ref, { id, kind: "wish", file: lookup.wishesRelPath });
      }
      pushItem({
        id,
        kind: "wish.add",
        file: lookup.wishesRelPath,
        heading: item.heading?.trim() || null,
        text: withDeadline(text, item.due, entry.occurredAt),
        ...(item.waiting_for_user && initialStatus !== "done" ? { waitingOnUser: true } : {}),
        status: initialStatus,
        requester: item.requester?.trim() || "user",
        category: item.category,
        quote: item.quote.trim(),
      });
      continue;
    }

    if (item.kind === "todo.add") {
      const text = cleanItemTitle(item.text ?? "", [entry.title, entry.link ?? ""]);
      if (!text || text.includes("<!--")) {
        reject(entry, item, "invalid_text", undefined, lookup.todoTargetRelPath);
        continue;
      }
      const parts = [withDeadline(text, item.due, entry.occurredAt)];
      const otherOwner = item.owner?.trim() && !/^(?:me|user|self|ich)$/i.test(item.owner.trim());
      if (otherOwner && item.owner && !text.toLowerCase().includes(item.owner.trim().toLowerCase())) {
        parts.push(`(${item.owner.trim()})`);
      }
      if (lookup.setAsideTitles.has(titleKey(text)) || lookup.setAsideTitles.has(titleKey(parts.join(" ")))) {
        reject(entry, item, "set_aside", undefined, lookup.todoTargetRelPath);
        continue;
      }
      // Reserve default todo_target for omitted file; preserve explicit file so writer logs read-only targets as skipped.
      const explicitFile = item.file?.trim() || null;
      const targetFile = explicitFile ?? lookup.todoTargetRelPath;
      const id = nextId(knownIds);
      knownIds.add(id);
      effectiveTodoDone.set(id, false);
      if (Number.isFinite(entryTs)) effectiveLastStatusTs.set(id, entryTs);
      if (item.ref && LOCAL_REF.test(item.ref)) {
        localRefMap.set(item.ref, { id, kind: "todo", file: targetFile });
      }
      const linkedWishIds: string[] = [];
      const seenWishIds = new Set<string>();
      for (const rawWishId of item.wish_ids ?? []) {
        const trimmed = rawWishId.trim();
        if (!trimmed) continue;
        const local = localRefMap.get(trimmed);
        const resolvedWishId = local ? (local.kind === "wish" ? local.id : null) : trimmed;
        if (!resolvedWishId || !effectiveWishStatus.has(resolvedWishId) || seenWishIds.has(resolvedWishId)) continue;
        seenWishIds.add(resolvedWishId);
        linkedWishIds.push(resolvedWishId);
      }
      pushItem({
        id,
        kind: "todo.add",
        ...(item.waiting_for_user && !otherOwner && !/\bwaiting on\b/i.test(text) ? { waitingOnUser: true } : {}),
        file: targetFile,
        heading: item.heading?.trim() || null,
        category: item.category,
        text: parts.join(" "),
        owner: item.owner?.trim() || null,
        due: item.due?.trim() || null,
        ...(linkedWishIds.length > 0
          ? { wishIds: linkedWishIds, wishCoverage: item.coverage === "partial" ? "partial" : "full" }
          : {}),
        quote: item.quote.trim(),
      });
      continue;
    }

    if (item.kind === "wish.status") {
      const rawId = item.id?.trim() ?? "";
      if (!rawId || !item.status) {
        reject(entry, item, "missing_id_or_status");
        continue;
      }
      const local = localRefMap.get(rawId);
      if (local && local.kind !== "wish") {
        reject(entry, item, "wrong_ref_kind", rawId, lookup.wishesRelPath);
        continue;
      }
      const resolvedId = local ? local.id : rawId;
      const currentStatus = effectiveWishStatus.get(resolvedId);
      if (!currentStatus) {
        reject(entry, item, "unknown_id", rawId, lookup.wishesRelPath);
        continue;
      }
      const file = local?.file ?? lookup.fileById.get(resolvedId) ?? lookup.wishesRelPath;
      // Concept §3: a status change from a source older than the item's last status change is dropped.
      const lastTs = lastStatusTsFor(resolvedId);
      if (Number.isFinite(lastTs) && Number.isFinite(entryTs) && entryTs < lastTs) {
        reject(entry, item, "older_than_last_status", resolvedId, file);
        continue;
      }
      effectiveWishStatus.set(resolvedId, item.status);
      if (Number.isFinite(entryTs)) effectiveLastStatusTs.set(resolvedId, entryTs);
      pushItem({
        id: resolvedId,
        kind: "wish.status",
        file,
        from: currentStatus,
        status: item.status,
        quote: item.quote.trim(),
      });
      continue;
    }

    if (item.kind === "wish.detail") {
      const rawId = item.id?.trim() ?? "";
      const raw = (item.text ?? "").replace(/\s+/g, " ").trim();
      if (!rawId || !raw || raw.includes("<!--")) {
        reject(entry, item, "invalid_detail", rawId || undefined, lookup.wishesRelPath);
        continue;
      }
      const text = cleanSubPoint(raw, [entry.title, entry.link ?? ""]);
      if (!text) {
        reject(entry, item, "technical_detail", rawId, lookup.wishesRelPath);
        continue;
      }
      const local = localRefMap.get(rawId);
      if (local && local.kind !== "wish") {
        reject(entry, item, "wrong_ref_kind", rawId, lookup.wishesRelPath);
        continue;
      }
      const resolvedId = local ? local.id : rawId;
      if (!effectiveWishStatus.has(resolvedId)) {
        reject(entry, item, "unknown_id", rawId, lookup.wishesRelPath);
        continue;
      }
      const file = local?.file ?? lookup.fileById.get(resolvedId) ?? lookup.wishesRelPath;
      pushItem({
        id: resolvedId,
        kind: "wish.detail",
        file,
        text,
        quote: item.quote.trim(),
      });
      continue;
    }

    if (item.kind === "todo.done") {
      const rawId = item.id?.trim() ?? "";
      if (!rawId) {
        reject(entry, item, "missing_id");
        continue;
      }
      const local = localRefMap.get(rawId);
      if (local && local.kind !== "todo") {
        reject(entry, item, "wrong_ref_kind", rawId, lookup.todoTargetRelPath);
        continue;
      }
      const resolvedId = local ? local.id : rawId;
      const currentDone = effectiveTodoDone.get(resolvedId);
      if (currentDone === undefined) {
        reject(entry, item, "unknown_id", rawId, lookup.todoTargetRelPath);
        continue;
      }
      const file = local?.file ?? lookup.fileById.get(resolvedId) ?? lookup.todoTargetRelPath;
      const lastTs = lastStatusTsFor(resolvedId);
      if (Number.isFinite(lastTs) && Number.isFinite(entryTs) && entryTs < lastTs) {
        reject(entry, item, "older_than_last_status", resolvedId, file);
        continue;
      }
      effectiveTodoDone.set(resolvedId, true);
      if (Number.isFinite(entryTs)) effectiveLastStatusTs.set(resolvedId, entryTs);
      pushItem({
        id: resolvedId,
        kind: "todo.done",
        file,
        from: currentDone,
        quote: item.quote.trim(),
      });
    }
  }

  // Emit batches in chronological entry order.
  const batches: ValidatedSourceBatch[] = [];
  for (const entry of chronologicalEntries) {
    const items = itemsByEntryId.get(entry.entryId);
    if (!items || items.length === 0) continue;
    batches.push({
      entry,
      source: {
        kind: "thread",
        threadId: entry.threadId,
        inboxEntryId: entry.entryId,
        title: entry.title,
        link: entry.link,
        occurredAt: entry.occurredAt,
      },
      items,
    });
  }

  return { batches, rejected };
}
