import { z } from "zod";

export const TodoStatusSchema = z.enum(["open", "partly", "done", "parked"]);
export type TodoStatus = z.infer<typeof TodoStatusSchema>;

// The fixed categories wishes and to-dos are grouped by: Application, Infrastructure, Research, People & follow-ups.
export const ITEM_CATEGORIES = ["app", "infra", "research", "people"] as const;
export const ItemCategorySchema = z.enum(ITEM_CATEGORIES);
export type ItemCategory = z.infer<typeof ItemCategorySchema>;

export const WishCoverageSchema = z.enum(["full", "partial"]);
export type WishCoverage = z.infer<typeof WishCoverageSchema>;

export const TodoSourceSchema = z.object({
  noteId: z.number().int(),
  title: z.string().nullable(),
  createdAt: z.string().nullable(),
});

export const ItemOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), threadId: z.string(), title: z.string().nullable(), link: z.string().nullable() }),
  z.object({ kind: z.literal("meeting"), noteId: z.number().int(), title: z.string().nullable() }),
  z.object({ kind: z.literal("user") }),
]);
export type ItemOrigin = z.infer<typeof ItemOriginSchema>;

export const TodoItemSchema = z.object({
  id: z.string(),
  line: z.number().int(),
  text: z.string(),
  status: TodoStatusSchema,
  done: z.boolean(),
  note: z.string().nullable(),
  linkedWishIds: z.array(z.string()),
  wishCoverage: WishCoverageSchema,
  source: TodoSourceSchema.nullable(),
  otherSources: z.array(TodoSourceSchema).optional(),
  // Set while wording, note and wish links are still what a meeting or thread extraction wrote; a status change keeps it.
  derivedFrom: z.object({ kind: z.enum(["meeting", "thread"]), title: z.string().nullable() }).optional(),
  // Who created it, kept through edits: a thread or meeting extraction, or the owner in the app.
  origin: ItemOriginSchema.optional(),
  file: z.string().optional(),
  editable: z.boolean().optional(),
  itemRevision: z.string().optional(),
  fileRevision: z.string().optional(),
  waitingOnUser: z.boolean().optional(),
  // Who the owner waits on to move it: a name, or "" for someone unnamed.
  waitingOn: z.string().optional(),
  snoozedUntil: z.string().nullable().optional(),
  category: ItemCategorySchema.optional(),
  // Plain text of the nearest heading above the item in its file.
  heading: z.string().optional(),
});

export const TodosProjectSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  root: z.string(),
  path: z.string(),
  state: z.enum(["ready", "missing", "unreadable"]),
  revision: z.string().nullable(),
  // False when an edit could not write the file back byte for byte (or a symlink redirects it): shown read-only.
  editable: z.boolean(),
  items: z.array(TodoItemSchema),
  parentId: z.string().nullable().optional(),
  parentOverride: z.string().nullable().optional(),
});

export const TodosResponseSchema = z.object({
  version: z.literal(1),
  observedAt: z.string(),
  projects: z.array(TodosProjectSchema),
});

// A saved per-item edit; an add names the item it created (its marker id, and for a to-do the file it went into).
export const ItemEditResponseSchema = z.object({
  ok: z.literal(true),
  itemId: z.string().optional(),
  file: z.string().optional(),
});

export const ProjectParentRequestSchema = z.object({
  projectId: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  reset: z.boolean().optional(),
});

export const ProjectParentResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1),
  parentId: z.string().nullable(),
  parentOverride: z.string().nullable(),
});

export const ParentSuggestionSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string().min(1),
  suggestedParentId: z.string().min(1),
  suggestedParentName: z.string().min(1),
  reason: z.string().min(1),
  confidence: z.number().min(0).max(1),
  createdAt: z.string(),
});

export const ParentSuggestionsResponseSchema = z.object({
  version: z.literal(1),
  suggestions: z.array(ParentSuggestionSchema),
});

export const ParentSuggestionActionRequestSchema = z.object({
  projectId: z.string().min(1),
  action: z.enum(["accept", "dismiss"]),
  suggestedParentId: z.string().min(1).optional(),
});

export const ParentSuggestionActionResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1),
  action: z.enum(["accept", "dismiss"]),
  parentId: z.string().nullable(),
  parentOverride: z.string().nullable(),
});

export type TodoItem = z.infer<typeof TodoItemSchema>;
export type TodosProject = z.infer<typeof TodosProjectSchema>;
export type TodosResponse = z.infer<typeof TodosResponseSchema>;
export type ProjectParentRequest = z.infer<typeof ProjectParentRequestSchema>;
export type ProjectParentResponse = z.infer<typeof ProjectParentResponseSchema>;
export type ParentSuggestion = z.infer<typeof ParentSuggestionSchema>;
export type ParentSuggestionsResponse = z.infer<typeof ParentSuggestionsResponseSchema>;
export type ParentSuggestionActionRequest = z.infer<typeof ParentSuggestionActionRequestSchema>;
export type ParentSuggestionActionResponse = z.infer<typeof ParentSuggestionActionResponseSchema>;
