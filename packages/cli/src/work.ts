import {
  ItemCategorySchema, TodoEditSchema, TodosResponseSchema, TodoStatusSchema,
  WishCoverageSchema, WishEditSchema, WishSubItemSchema,
} from "@pa/shared";
import { z } from "zod";
import { CliError, request } from "./client";

const id = z.string().regex(/^[A-Za-z0-9_-]{4,32}$/);
const revision = z.string().min(1).max(64);
const kind = z.enum(["wish", "todo"]);
const sentence = z.string().min(1).max(2000).regex(/^(?!.*<!--)[^\x00-\x1f\x7f\u2028\u2029]+$/).trim().min(1);
const person = z.string().max(80).regex(/^[^\x00-\x1f\x7f\u2028\u2029\uFFFD]*$/).refine((name) => name.isWellFormed()).trim();
const fields = {
  status: TodoStatusSchema.optional(), note: sentence.nullable().optional(),
  linkedWishIds: z.array(id).max(20).optional(), wishCoverage: WishCoverageSchema.optional(),
};
const target = { kind, id, revision };
const inputs = {
  list: z.strictObject({ kind }).describe("List one project's items and file revisions. Null IDs cannot be targeted."),
  read: z.strictObject({ kind, id }).describe("Read one current item by stable ID."),
  history: z.strictObject({ kind, id }).describe("Read recorded changes for an ID, including retired items."),
  create: z.strictObject({ kind, revision: revision.nullable(), text: sentence, ...fields })
    .describe("Create in the primary list using list.revision. Links and coverage are for to-dos only."),
  update: z.strictObject({
    ...target, ...fields, text: sentence.optional(), category: ItemCategorySchema.nullable().optional(),
    snoozedUntil: z.iso.datetime().nullable().optional(), waitingOn: person.nullable().optional(),
  }).describe("Use item.revision. Set status, text, note or replace to-do links. Send category, snooze or waitingOn (a name, \"\" for someone unnamed) alone. Null clears."),
  delete: z.strictObject(target).describe("Delete an item at item.revision."),
  subpoint: z.strictObject({ ...target, kind: z.literal("wish"), index: z.int().nonnegative(), text: sentence.nullable() })
    .describe("Replace a wish sub-point by zero-based index at item.revision. Null deletes it."),
  move: z.strictObject({ ...target, anchor: id, position: z.enum(["before", "after"]) })
    .describe("Move a top-level item before or after a sibling ID at item.revision."),
  add_subpoint: z.strictObject({ ...target, kind: z.literal("wish"), text: sentence })
    .describe("Append a plain wish sub-point at item.revision."),
  merge: z.strictObject({ kind, revision, ids: z.array(id).min(2).max(50), title: sentence.max(400).optional() })
    .describe("Combine same-file items at item.revision. First ID survives."),
};

export function workTools() {
  return Object.entries(inputs).map(([name, schema]) => ({
    name: "pa_" + name, description: schema.description, inputSchema: z.toJSONSchema(schema, { io: "input" }),
  }));
}

export function workError(error: unknown) {
  if (error instanceof CliError) return { code: error.code, message: error.message };
  if (error instanceof z.ZodError) return { code: "invalid_input", message: z.prettifyError(error) };
  if (error instanceof SyntaxError) return { code: "invalid_input", message: "Expected valid JSON" };
  return { code: "invalid_input", message: "Expected --root /absolute/project operation [JSON]" };
}

const wishList = z.object({
  projects: z.array(z.object({
    root: z.string(),
    list: z.object({
      state: z.enum(["ready", "missing", "unreadable"]), revision: revision.nullable(), editable: z.boolean().optional(),
      sections: z.array(z.object({ wishes: z.array(z.object({
        id: z.string(), line: z.int().positive(), textMd: z.string(), status: z.union([TodoStatusSchema, z.literal("none")]),
        effectiveStatus: TodoStatusSchema, detailMd: z.string().nullable(), note: z.string().nullable(),
        category: ItemCategorySchema.optional(), snoozedUntil: z.string().optional(), waitingOn: z.string().optional(),
        subItems: z.array(WishSubItemSchema).optional(), snoozable: z.boolean().optional(),
      })) })),
    }),
  })),
});
const history = z.array(z.object({
  id: z.string(), ts: z.string(), kind: z.string(), text: z.string().nullable(),
  status: z.string().nullable(), source: z.string(), title: z.string().nullable(),
  actor: z.string().nullable().optional(), itemId: z.string().optional(), relatedTodoId: z.string().optional(),
  link: z.string().nullish(), sourceId: z.string().optional(),
  changes: z.array(z.object({ field: z.string(), before: z.string().nullable(), after: z.string().nullable() })).optional(),
}));
const ok = z.object({ ok: z.literal(true) });
const timeout = 15_000;

function unique<T>(matches: T[]): T {
  if (!matches.length) throw new CliError("Target not found in project", "not_found");
  if (matches.length !== 1) throw new CliError("Multiple matching targets", "ambiguous");
  return matches[0]!;
}

async function snapshot(root: string, scope: "wish" | "todo") {
  if (scope === "wish") {
    const data = await request(wishList, "GET", "/api/chat-wishes", undefined, timeout);
    const { list } = unique(data.projects.filter(p => p.root === root));
    const editable = list.state !== "unreadable" && list.editable !== false;
    const items = list.sections.flatMap(section => section.wishes.map(w => ({
      id: w.snoozable ? w.id : null, text: w.textMd, status: w.status, effectiveStatus: w.effectiveStatus,
      note: w.note, detail: w.detailMd, subpoints: w.subItems?.map(s => s.text) ?? [],
      category: w.category, snoozedUntil: w.snoozedUntil, waitingOn: w.waitingOn, revision: list.revision,
      editable: editable && !!w.snoozable, line: w.line, subs: w.subItems, file: undefined,
    })));
    return { root, kind: scope, state: list.state, revision: list.revision, editable, items };
  }
  const data = await request(TodosResponseSchema, "GET", "/api/todos", undefined, timeout);
  const p = unique(data.projects.filter(p => p.root === root));
  const items = p.items.map(t => ({
    id: id.safeParse(t.id).success ? t.id : null, text: t.text, status: t.status, note: t.note,
    category: t.category, snoozedUntil: t.snoozedUntil, waitingOn: t.waitingOn, linkedWishIds: t.linkedWishIds,
    wishCoverage: t.wishCoverage, heading: t.heading, revision: t.fileRevision ?? p.revision,
    editable: p.state === "ready" && (t.editable ?? p.editable) && id.safeParse(t.id).success,
    line: t.line, file: t.file, subs: undefined,
  }));
  return { root, kind: scope, state: p.state, revision: p.revision, editable: p.editable && p.state === "ready", items };
}

type Row = Awaited<ReturnType<typeof snapshot>>["items"][number];
function present({ line, subs, ...row }: Row) { return row; }

function checkRevision(row: { editable: boolean; revision: string | null }, expected: string | null) {
  if (!row.editable) throw new CliError("List or item is read-only", "readonly");
  if (row.revision !== expected) throw new CliError("Revision changed. Read again before editing.", "stale");
}

async function validateLinks(root: string, type: string, changes: z.infer<typeof inputs.create | typeof inputs.update>, row?: Row) {
  const { linkedWishIds, wishCoverage } = changes;
  if (!linkedWishIds && !wishCoverage) return;
  if (type !== "todo") throw new CliError("Only to-dos carry links", "invalid_input");
  const links = linkedWishIds ?? (row && "linkedWishIds" in row ? row.linkedWishIds : []);
  if (new Set(links).size !== links.length || (wishCoverage && !links.length)) {
    throw new CliError("Use distinct linked IDs and set coverage only with links", "invalid_input");
  }
  if (linkedWishIds?.length) {
    const wishes = await snapshot(root, "wish");
    for (const key of linkedWishIds) unique(wishes.items.filter(w => w.id === key));
  }
}

function parseOperation(operation: string, args: unknown) {
  switch (operation) {
    case "list": return { operation, ...inputs.list.parse(args) } as const;
    case "read": return { operation, ...inputs.read.parse(args) } as const;
    case "history": return { operation, ...inputs.history.parse(args) } as const;
    case "create": return { operation, ...inputs.create.parse(args) } as const;
    case "update": return { operation, ...inputs.update.parse(args) } as const;
    case "delete": return { operation, ...inputs.delete.parse(args) } as const;
    case "subpoint": return { operation, ...inputs.subpoint.parse(args) } as const;
    case "move": return { operation, ...inputs.move.parse(args) } as const;
    case "add_subpoint": return { operation, ...inputs.add_subpoint.parse(args) } as const;
    case "merge": return { operation, ...inputs.merge.parse(args) } as const;
    default: throw new CliError("Unknown operation", "invalid_input");
  }
}

export async function work(root: string, operation: string, args: unknown) {
  if (!root.startsWith("/")) throw new CliError("Expected absolute project root", "invalid_input");
  const input = parseOperation(operation, args);
  const { kind } = input;
  const list = await snapshot(root, kind);
  const matches = (key: string) => list.items.filter(item => item.id === key);
  const lookup = (key: string) => unique(matches(key));
  if (input.operation === "list") {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const { id } of list.items) {
      if (!id) continue;
      if (seen.has(id)) repeated.add(id);
      seen.add(id);
    }
    return { ...list, items: list.items.map(row =>
      row.id && repeated.has(row.id) ? { ...present(row), id: null, editable: false } : present(row)) };
  }
  if (input.operation === "history") {
    if (matches(input.id).length > 1) throw new CliError("Multiple matching targets", "ambiguous");
    const query = new URLSearchParams({ root, kind, id: input.id, includeSubprojects: "false" });
    return request(history, "GET", "/api/activity/history?" + query, undefined, timeout);
  }
  if (input.operation === "read") return present(lookup(input.id));
  const { revision } = input;
  const base = kind === "wish" ? "/api/chat-wishes" : "/api/todos";
  const lease = { root, session: "pa-agent-" + crypto.randomUUID() };
  const mutation = { ...lease, revision };
  let file: string | undefined;
  let edit: unknown;
  let selection: { lines: number[]; title?: string } | { action: "add_sub"; id: string; text: string }
    | { action: "move"; id: string; position: "before" | "after"; anchor: string } | undefined;
  if (input.operation === "merge") {
    if (new Set(input.ids).size !== input.ids.length) throw new CliError("Duplicate merge IDs", "invalid_input");
    const rows = input.ids.map(lookup);
    file = rows[0]!.file;
    for (const row of rows) {
      if (row.file !== file) throw new CliError("Merge requires one file", "unsupported");
      checkRevision(row, revision);
    }
    selection = { lines: rows.map(row => row.line), title: input.title };
  } else if (input.operation === "create") {
    checkRevision(list, revision);
    await validateLinks(root, kind, input);
    const { operation: op, kind: _, revision: expected, ...changes } = input;
    edit = { type: "add", ...changes, ...(kind === "wish" ? { sectionLine: null, status: input.status ?? "open" } : {}) };
  } else {
    const row = lookup(input.id);
    checkRevision(row, revision);
    file = row.file;
    const address = kind === "wish" ? { line: row.line, textMd: row.text } : { line: row.line, current: row.text };
    if (input.operation === "move") {
      const anchor = lookup(input.anchor);
      if (anchor.file !== file || input.anchor === input.id) throw new CliError("Choose distinct siblings in one file", "invalid_input");
      checkRevision(anchor, revision);
      selection = { action: "move", id: input.id, anchor: input.anchor, position: input.position };
    } else if (input.operation === "add_subpoint") {
      selection = { action: "add_sub", id: input.id, text: input.text };
    } else if (input.operation === "subpoint") {
      const sub = row.subs?.[input.index];
      if (!sub) throw new CliError("Sub-point not found", "not_found");
      edit = { ...address, subLine: sub.line, current: sub.text,
        ...(input.text === null ? { type: "delete_sub" } : { type: "set_sub", text: input.text }) };
    } else if (input.operation === "delete") {
      edit = { type: "delete", ...address };
    } else {
      const { operation: op, id: _, kind: type, revision: expected, ...changes } = input;
      const count = Object.keys(changes).length;
      if (!count || (count > 1 && ("category" in changes || "snoozedUntil" in changes || "waitingOn" in changes))) {
        throw new CliError("Supply changes. Send category, snoozedUntil or waitingOn separately.", "invalid_input");
      }
      await validateLinks(root, kind, input, row);
      edit = { type: "set", ...address, ...changes };
    }
  }
  const body = selection ? { ...mutation, file, text: selection } : {
    ...mutation, file, ...(kind === "todo" ? { strictRevision: true } : {}),
    edit: (kind === "wish" ? WishEditSchema : TodoEditSchema).parse(edit),
  };
  let released = true;
  let created: string | null | undefined;
  try {
    await request(ok, "POST", base + "/edit/begin", lease, timeout);
    if (selection) await request(z.object({ revision: z.string() }), "POST", base + "/file", body, timeout);
    else await request(ok, "POST", base + "/items", body, timeout);
    if (input.operation === "create") {
      // The write landed; a failed re-list only costs the ID, never a retry.
      const after = await snapshot(root, kind).catch(() => null);
      const fresh = after?.items.filter(row => row.id && !list.items.some(o => o.id === row.id)) ?? [];
      if (fresh.length === 1) created = fresh[0]!.id;
    }
  } finally {
    try {
      await request(ok, "POST", base + "/edit/end", lease, timeout);
    } catch {
      released = false;
    }
  }
  const result = created ? { ok: true, id: created } : { ok: true };
  return released ? result : { ...result, warning: "Write succeeded but lease release was not confirmed. Do not retry." };
}
