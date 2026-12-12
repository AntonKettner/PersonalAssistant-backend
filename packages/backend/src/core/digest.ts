import { parseWishes, type WishStatus } from "../automations/wishesMarkdown";
import { parseTodoLines, sectionHeadings, splitLinesPreservingEndings } from "../todos/parser";
import { readTodos } from "../todos/todos";
import { classifyListWrite, type EffectiveMap } from "./fileMap";
import { parseTrailingMarker } from "./markers";
import { isSetAside, setAsideTodoLines, titleKey } from "./setAside";
import { type ProjectRegistry } from "./registry";
import { readText } from "./safety";

// Default budget ~40k tokens (~4 chars/token).
export const DEFAULT_DIGEST_MAX_CHARS = 160_000;

export type DigestLookup = {
  wishesRelPath: string;
  wishesWritable: boolean;
  todoTargetRelPath: string;
  todoTargetWritable: boolean;
  timelineRelPath: string;
  timelineWritable: boolean;
  writableTodoFiles: Set<string>;
  wishStatusById: Map<string, Exclude<WishStatus, "none" | "parked">>;
  todoDoneById: Map<string, boolean>;
  fileById: Map<string, string>;
  // Title keys of set-aside items, which extraction may not add again.
  setAsideTitles: Set<string>;
};

export type ReextractDigestFilter = {
  kind: "meeting";
  noteId: number;
  uneditedItemIds: ReadonlySet<string>;
  editedSurvivorIds: ReadonlySet<string>;
};

export type ProjectDigest = {
  text: string;
  lookup: DigestLookup;
  truncatedDone: number;
  shortenedWishes: number;
};

type DigestWishEntry = {
  id: string | null;
  status: WishStatus;
  sectionTitle: string | null;
  title: string;
  detail: string | null;
  editedSurvivor?: boolean;
};

type DigestTodoEntry = {
  id: string | null;
  file: string;
  heading: string | null;
  done: boolean;
  text: string;
  editedSurvivor?: boolean;
};

const MAX_TIMELINE_LINES = 30;
// Set-aside items still count against re-adds by title when they no longer fit the digest.
const MAX_PARKED_LINES = 100;
const MAX_TIMELINE_CHARS = 4000;

function stripMeetingTimelineBlock(markdown: string, noteId: number): string {
  const start = `<!-- pa:note:${noteId} -->`;
  const end = `<!-- /pa:note:${noteId} -->`;
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let inside = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inside && trimmed === start) {
      inside = true;
      continue;
    }
    if (inside) {
      if (trimmed === end) inside = false;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/** A file's headings, untitled ones included as boundaries; a file the Markdown check rejects has none instead of failing the digest. */
function digestHeadings(lines: readonly string[]): { index: number; title: string }[] {
  try {
    return sectionHeadings(lines);
  } catch {
    return [];
  }
}

const titled = (headings: readonly { title: string }[]) => headings.map((h) => h.title).filter(Boolean);

const headingForLine = (headings: readonly { index: number; title: string }[], lineNum: number) =>
  headings.findLast((h) => h.index <= lineNum - 2)?.title || null;

// Builds a fixed-budget per-project digest of headings, open items (full), done items (one-line), and recent timeline entries.
export function buildProjectDigest(params: {
  projectId: string;
  projectName: string;
  effectiveMap: EffectiveMap;
  registry: Pick<ProjectRegistry, "isFileWriteAllowed">;
  maxChars?: number;
  reextractSource?: ReextractDigestFilter;
  now?: Date;
}): ProjectDigest {
  const { projectId, projectName, effectiveMap, registry, maxChars = DEFAULT_DIGEST_MAX_CHARS, reextractSource, now = new Date() } = params;
  const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);

  const wishesDecision = classifyListWrite(effectiveMap.wishes, isAllowed);
  const todoTargetDecision = classifyListWrite(effectiveMap.todo_target, isAllowed);
  const timelineDecision = classifyListWrite(effectiveMap.timeline, isAllowed);

  const lookup: DigestLookup = {
    wishesRelPath: effectiveMap.wishes.path,
    wishesWritable: wishesDecision.writable,
    todoTargetRelPath: effectiveMap.todo_target.path,
    todoTargetWritable: todoTargetDecision.writable,
    timelineRelPath: effectiveMap.timeline.path,
    timelineWritable: timelineDecision.writable,
    writableTodoFiles: new Set<string>(),
    wishStatusById: new Map(),
    todoDoneById: new Map(),
    fileById: new Map(),
    setAsideTitles: new Set(),
  };

  const fileHeadings: { file: string; kind: "wishes" | "todos"; writable: boolean; headings: string[] }[] = [];
  const openWishes: DigestWishEntry[] = [];
  const doneWishes: DigestWishEntry[] = [];
  const openTodos: DigestTodoEntry[] = [];
  const doneTodos: DigestTodoEntry[] = [];
  // Set-aside items are shown so nothing re-adds them, but without an id, so nothing can target or link them.
  const parkedItems: string[] = [];
  const setAside = (kind: "wish" | "todo", title: string) => {
    lookup.setAsideTitles.add(titleKey(title));
    parkedItems.push(`${kind} | ${title.replace(/\s+/g, " ").trim()}`);
  };

  if (wishesDecision.readable && wishesDecision.absPath) {
    const md = readText(wishesDecision.absPath) ?? "";
    const rawLines = splitLinesPreservingEndings(md);
    const headings = digestHeadings(rawLines);
    fileHeadings.push({
      file: effectiveMap.wishes.path,
      kind: "wishes",
      writable: wishesDecision.writable,
      headings: titled(headings),
    });
    const model = parseWishes(md);
    for (const section of model.sections) {
      for (const wish of section.wishes) {
        const rawLine = (rawLines[wish.line - 1] ?? "").replace(/\r?\n$/, "");
        const trailing = parseTrailingMarker(rawLine);
        const hasRealMarkerId = Boolean(trailing.marker?.id && wish.id === trailing.marker.id);
        if (hasRealMarkerId && reextractSource?.uneditedItemIds.has(wish.id)) continue;
        if (isSetAside(wish, now)) {
          setAside("wish", wish.textMd);
          continue;
        }
        // Items of read-only files or status-less wishes appear without an ID so they are not re-added or targeted.
        const id = wishesDecision.writable && hasRealMarkerId && wish.status !== "none" ? wish.id : null;
        if (id && wish.status !== "none" && wish.status !== "parked") {
          lookup.wishStatusById.set(id, wish.status);
          lookup.fileById.set(id, effectiveMap.wishes.path);
        }
        const entry: DigestWishEntry = {
          id,
          status: wish.status,
          sectionTitle: headingForLine(headings, wish.line),
          title: wish.textMd.replace(/\s+/g, " ").trim(),
          detail: wish.detailMd,
          editedSurvivor: Boolean(hasRealMarkerId && reextractSource?.editedSurvivorIds.has(wish.id)),
        };
        if (wish.status === "done") doneWishes.push(entry);
        else openWishes.push(entry);
      }
    }
  } else {
    fileHeadings.push({
      file: effectiveMap.wishes.path,
      kind: "wishes",
      writable: wishesDecision.writable,
      headings: [],
    });
  }

  const seenTodoAbs = new Set<string>();
  const todoEntries = [effectiveMap.todo_target, ...effectiveMap.todos];
  for (const entry of todoEntries) {
    const decision = classifyListWrite(entry, isAllowed);
    if (decision.writable) lookup.writableTodoFiles.add(entry.path);
    if (!decision.readable || !decision.absPath || seenTodoAbs.has(decision.absPath)) continue;
    seenTodoAbs.add(decision.absPath);
    try {
      const file = readTodos(decision.absPath);
      const md = file?.text ?? "";
      const headings = digestHeadings(splitLinesPreservingEndings(md));
      fileHeadings.push({
        file: entry.path,
        kind: "todos",
        writable: decision.writable,
        headings: titled(headings),
      });
      if (!md) continue;
      const parsed = parseTodoLines(md, "Todos file");
      const aside = setAsideTodoLines(parsed.tasks);
      for (const task of parsed.tasks) {
        const markerId = task.marker?.id ?? null;
        if (markerId && reextractSource?.uneditedItemIds.has(markerId)) continue;
        if (aside.has(task.line)) {
          setAside("todo", task.text);
          continue;
        }
        const id = decision.writable && markerId ? markerId : null;
        if (id) {
          lookup.todoDoneById.set(id, task.done);
          lookup.fileById.set(id, entry.path);
        }
        const todo: DigestTodoEntry = {
          id,
          file: entry.path,
          heading: headingForLine(headings, task.line),
          done: task.done,
          text: task.text,
          editedSurvivor: Boolean(markerId && reextractSource?.editedSurvivorIds.has(markerId)),
        };
        if (task.done) doneTodos.push(todo);
        else openTodos.push(todo);
      }
    } catch {
      // Unreadable or oversized to-do files are skipped cleanly from the digest.
    }
  }

  let recentTimelineLines: string[] = [];
  if (timelineDecision.readable && timelineDecision.absPath) {
    const rawTimeline = readText(timelineDecision.absPath) ?? "";
    const filteredTimeline = reextractSource?.kind === "meeting" ? stripMeetingTimelineBlock(rawTimeline, reextractSource.noteId) : rawTimeline;
    const contentLines = filteredTimeline
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0 && !/^<!--\s*\/?pa:note:/.test(l.trim()));
    const tail = contentLines.slice(-MAX_TIMELINE_LINES);
    let chars = 0;
    const kept: string[] = [];
    for (let i = tail.length - 1; i >= 0; i--) {
      const line = tail[i]!;
      if (chars + line.length + 1 > MAX_TIMELINE_CHARS && kept.length > 0) break;
      kept.unshift(line);
      chars += line.length + 1;
    }
    recentTimelineLines = kept;
  }

  const render = (dropDoneCount: number, shortenWishCount: number): string => {
    const out: string[] = [];
    out.push(`Project: ${projectName} (${projectId})`);
    out.push("");
    out.push("## Files and headings");
    for (const f of fileHeadings) {
      const access = f.writable ? "writable" : "read-only";
      const h = f.headings.length > 0 ? f.headings.join(" | ") : "(no headings yet)";
      out.push(`- ${f.file} [${f.kind}, ${access}]: ${h}`);
    }

    out.push("");
    out.push("## Open / partly wishes");
    if (openWishes.length === 0) {
      out.push("(none)");
    } else {
      for (let i = 0; i < openWishes.length; i++) {
        const w = openWishes[i]!;
        const idPart = w.id ?? "readonly";
        const editedTag = w.editedSurvivor ? " [from this meeting, edited]" : "";
        const label = w.sectionTitle ? ` [${w.sectionTitle}]` : "";
        out.push(`- [${idPart}] (${w.status})${label}${editedTag} ${w.title}`);
        if (w.detail && i >= shortenWishCount) {
          for (const dLine of w.detail.split(/\r?\n/)) {
            if (dLine.trim()) out.push(`  ${dLine}`);
          }
        }
      }
    }

    out.push("");
    out.push("## Open to-dos");
    if (openTodos.length === 0) {
      out.push("(none)");
    } else {
      for (const t of openTodos) {
        const idPart = t.id ?? "readonly";
        const loc = t.heading ? `${t.file} :: ${t.heading}` : t.file;
        const editedTag = t.editedSurvivor ? " [from this meeting, edited]" : "";
        out.push(`- [${idPart}] (${loc})${editedTag} ${t.text}`);
      }
    }

    out.push("");
    out.push("## Parked or snoozed items (set aside by the user; never act on them)");
    if (parkedItems.length === 0) out.push("(none)");
    else for (const line of parkedItems.slice(-MAX_PARKED_LINES)) out.push(`- ${line}`);

    // Done items: one line each (`id | kind | status | title`), dropped oldest-first when over budget.
    const allDone = [
      ...doneWishes.map((w) => `${w.id ?? "-"} | wish | done | ${w.title}${w.editedSurvivor ? " [from this meeting, edited]" : ""}`),
      ...doneTodos.map((t) => `${t.id ?? "-"} | todo | done | ${t.text}${t.editedSurvivor ? " [from this meeting, edited]" : ""}`),
    ];
    const keptDone = dropDoneCount > 0 ? allDone.slice(dropDoneCount) : allDone;
    out.push("");
    out.push("## Done items");
    if (keptDone.length === 0) {
      out.push("(none)");
    } else {
      for (const line of keptDone) out.push(line);
    }

    if (recentTimelineLines.length > 0) {
      out.push("");
      out.push("## Recent timeline");
      for (const line of recentTimelineLines) out.push(line);
    }
    return out.join("\n");
  };

  const totalDone = doneWishes.length + doneTodos.length;
  let dropDone = 0;
  let shortenWishes = 0;
  let text = render(dropDone, shortenWishes);

  // Over budget step 1: drop done lines oldest first.
  if (text.length > maxChars && totalDone > 0) {
    let lo = 0;
    let hi = totalDone;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (render(mid, 0).length <= maxChars) hi = mid;
      else lo = mid;
      if (hi - lo <= 1) {
        dropDone = render(lo, 0).length <= maxChars ? lo : hi;
        break;
      }
    }
    text = render(dropDone, 0);
  }

  // Over budget step 2: shorten the oldest open wishes to their title (drop details).
  if (text.length > maxChars && openWishes.length > 0) {
    let lo = 0;
    let hi = openWishes.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (render(dropDone, mid).length <= maxChars) hi = mid;
      else lo = mid;
      if (hi - lo <= 1) {
        shortenWishes = render(dropDone, lo).length <= maxChars ? lo : hi;
        break;
      }
    }
    text = render(dropDone, shortenWishes);
  }

  // Hard cap fallback if even titles exceed maxChars.
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 24))}\n…(digest truncated)`;
  }

  // Remove any dropped done item IDs from lookup so the validator never accepts IDs absent from the rendered prompt.
  if (dropDone > 0) {
    const allDoneIds = [...doneWishes.map((w) => w.id), ...doneTodos.map((t) => t.id)];
    for (const droppedId of allDoneIds.slice(0, dropDone)) {
      if (!droppedId) continue;
      lookup.wishStatusById.delete(droppedId);
      lookup.todoDoneById.delete(droppedId);
      lookup.fileById.delete(droppedId);
    }
  }

  return { text, lookup, truncatedDone: dropDone, shortenedWishes: shortenWishes };
}
