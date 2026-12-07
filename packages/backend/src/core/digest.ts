import { parseWishes, type WishStatus } from "../automations/wishesMarkdown";
import { parseTodoLines, splitLinesPreservingEndings } from "../todos/parser";
import { readTodos } from "../todos/todos";
import { classifyListWrite, type EffectiveMap } from "./fileMap";
import { parseTrailingMarker } from "./markers";
import { type ProjectRegistry } from "./registry";
import { readText } from "./safety";

// Default budget ~40k tokens (~4 chars/token).
export const DEFAULT_DIGEST_MAX_CHARS = 160_000;

export type DigestLookup = {
  wishesRelPath: string;
  wishesWritable: boolean;
  todoTargetRelPath: string;
  todoTargetWritable: boolean;
  writableTodoFiles: Set<string>;
  wishStatusById: Map<string, Exclude<WishStatus, "none">>;
  todoDoneById: Map<string, boolean>;
  fileById: Map<string, string>;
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
  sectionTitle: string;
  title: string;
  detail: string | null;
};

type DigestTodoEntry = {
  id: string | null;
  file: string;
  heading: string | null;
  done: boolean;
  text: string;
};

function extractMarkdownHeadings(text: string): string[] {
  const headings: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*#*$/.exec(line.replace(/^\uFEFF/, ""));
    if (m?.[1]) headings.push(m[1].trim());
  }
  return headings;
}

function headingForLine(lines: readonly string[], lineNum: number): string | null {
  for (let i = Math.min(lineNum - 2, lines.length - 1); i >= 0; i--) {
    const m = /^#{1,6}\s+(.+?)\s*#*$/.exec((lines[i] ?? "").replace(/^\uFEFF/, "").replace(/\r?\n$/, ""));
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

// Builds a fixed-budget per-project digest of headings, open items (full), and done items (one-line).
export function buildProjectDigest(params: {
  projectId: string;
  projectName: string;
  effectiveMap: EffectiveMap;
  registry: Pick<ProjectRegistry, "isFileWriteAllowed">;
  maxChars?: number;
}): ProjectDigest {
  const { projectId, projectName, effectiveMap, registry, maxChars = DEFAULT_DIGEST_MAX_CHARS } = params;
  const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);

  const wishesDecision = classifyListWrite(effectiveMap.wishes, isAllowed);
  const todoTargetDecision = classifyListWrite(effectiveMap.todo_target, isAllowed);

  const lookup: DigestLookup = {
    wishesRelPath: effectiveMap.wishes.path,
    wishesWritable: wishesDecision.writable,
    todoTargetRelPath: effectiveMap.todo_target.path,
    todoTargetWritable: todoTargetDecision.writable,
    writableTodoFiles: new Set<string>(),
    wishStatusById: new Map(),
    todoDoneById: new Map(),
    fileById: new Map(),
  };

  const fileHeadings: { file: string; kind: "wishes" | "todos"; writable: boolean; headings: string[] }[] = [];
  const openWishes: DigestWishEntry[] = [];
  const doneWishes: DigestWishEntry[] = [];
  const openTodos: DigestTodoEntry[] = [];
  const doneTodos: DigestTodoEntry[] = [];

  if (wishesDecision.readable && wishesDecision.absPath) {
    const md = readText(wishesDecision.absPath) ?? "";
    fileHeadings.push({
      file: effectiveMap.wishes.path,
      kind: "wishes",
      writable: wishesDecision.writable,
      headings: extractMarkdownHeadings(md),
    });
    const rawLines = splitLinesPreservingEndings(md);
    const model = parseWishes(md);
    for (const section of model.sections) {
      for (const wish of section.wishes) {
        const rawLine = (rawLines[wish.line - 1] ?? "").replace(/\r?\n$/, "");
        const trailing = parseTrailingMarker(rawLine);
        const hasRealMarkerId = Boolean(trailing.marker?.id && wish.id === trailing.marker.id);
        // Items of read-only files or status-less wishes appear without an ID so they are not re-added or targeted.
        const id = wishesDecision.writable && hasRealMarkerId && wish.status !== "none" ? wish.id : null;
        if (id && wish.status !== "none") {
          lookup.wishStatusById.set(id, wish.status);
          lookup.fileById.set(id, effectiveMap.wishes.path);
        }
        const entry: DigestWishEntry = {
          id,
          status: wish.status,
          sectionTitle: section.title,
          title: wish.textMd.replace(/\s+/g, " ").trim(),
          detail: wish.detailMd,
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
      fileHeadings.push({
        file: entry.path,
        kind: "todos",
        writable: decision.writable,
        headings: extractMarkdownHeadings(md),
      });
      if (!md) continue;
      const parsed = parseTodoLines(md, "Todos file");
      for (const task of parsed.tasks) {
        const id = decision.writable && task.marker?.id ? task.marker.id : null;
        if (id) {
          lookup.todoDoneById.set(id, task.done);
          lookup.fileById.set(id, entry.path);
        }
        const todo: DigestTodoEntry = {
          id,
          file: entry.path,
          heading: headingForLine(parsed.lines, task.line),
          done: task.done,
          text: task.text,
        };
        if (task.done) doneTodos.push(todo);
        else openTodos.push(todo);
      }
    } catch {
      // Unreadable or oversized to-do files are skipped cleanly from the digest.
    }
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
    out.push("## Open / partly / reopened wishes");
    if (openWishes.length === 0) {
      out.push("(none)");
    } else {
      for (let i = 0; i < openWishes.length; i++) {
        const w = openWishes[i]!;
        const idPart = w.id ?? "readonly";
        out.push(`- [${idPart}] (${w.status}) [${w.sectionTitle}] ${w.title}`);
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
        out.push(`- [${idPart}] (${loc}) ${t.text}`);
      }
    }

    // Done items: one line each (`id | kind | status | title`), dropped oldest-first when over budget.
    const allDone = [
      ...doneWishes.map((w) => `${w.id ?? "-"} | wish | done | ${w.title}`),
      ...doneTodos.map((t) => `${t.id ?? "-"} | todo | done | ${t.text}`),
    ];
    const keptDone = dropDoneCount > 0 ? allDone.slice(dropDoneCount) : allDone;
    out.push("");
    out.push("## Done items");
    if (keptDone.length === 0) {
      out.push("(none)");
    } else {
      for (const line of keptDone) out.push(line);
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
