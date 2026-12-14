#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  HealthResponseSchema, type ItemCategory, ListCategorizeResponseSchema, ListTidyResponseSchema, type TodoItem, TodosResponseSchema, MeetingsDryRunResponseSchema, MeetingsDryRunSchema, MeetingsSyncResponseSchema, type MeetingsSyncRequest, type TriageApplyRequest,
  VoiceDispatchResponseSchema, VoiceLaunchConsumeResponseSchema,
} from "@pa/shared";
import { resolveRuntimeDirs } from "@pa/shared/paths";
import { z } from "zod";
import { workCommand } from "./workCommand";
import { CliError, request, request as requestBackend } from "./client";

const USAGE = `Usage:
  pa --help
  pa work --root <absolute project root> <schema|list|read|history|create|update|delete|subpoint|add_subpoint|move|merge|mcp> [JSON]
  pa health
  pa voice dispatch --text "<command>"
  pa voice launch [--socket <path>] <uuid>
  pa meetings sync [--note-id <id>] [--force]
  pa meetings dry-run [--limit N]
  pa triage apply <id> (--attach <project> | --new <name> [--parent privat|projects] [--git-init] | --dismiss)
  pa lists tidy --root <project root> [--todos [--file <relative path>]] [--apply]
    (the dry run stores its proposal; --apply saves exactly that proposal, or refuses if there is none or the file changed)
  pa lists categorize --root <project root> [--dry-run]
    (sorts the project's uncategorized wishes and to-dos into categories; only the PA marker of each item changes)`;

class UsageError extends Error {}

const print = (data: unknown) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);

async function launch(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { socket: { type: "string" } } });
  const [id] = positionals;
  if (positionals.length !== 1 || !z.uuid().safeParse(id).success) throw new UsageError("Invalid launch id");
  if (values.socket !== undefined && !values.socket.startsWith("/")) throw new UsageError("--socket must be an absolute path");
  const { argv, cwd } = await request(VoiceLaunchConsumeResponseSchema, "POST", `/api/voice/launch/${id}/consume`, undefined, 5000, values.socket);
  process.chdir(cwd);
  const env = { ...process.env };
  delete env.PA_TALKBACK_SUPPRESS;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(argv, { cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  } catch {
    throw new CliError(`Cannot start ${argv[0]}`);
  }
  const ignore = () => {};
  process.on("SIGINT", ignore);
  process.on("SIGQUIT", ignore);
  return child.exited;
}

function triageRequest(args: string[]): { id: string; body: TriageApplyRequest } {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    attach: { type: "string" }, new: { type: "string" }, parent: { type: "string" }, "git-init": { type: "boolean" }, dismiss: { type: "boolean" },
  } });
  const [id] = positionals;
  const actions = [values.attach !== undefined, values.new !== undefined, values.dismiss === true].filter(Boolean).length;
  if (!id || positionals.length !== 1 || actions !== 1) throw new UsageError("Give one triage id and exactly one action");
  if (values.attach !== undefined) return { id, body: { action: "attach", project_id: values.attach } };
  if (values.new !== undefined) {
    const parent = values.parent ?? "privat";
    if (parent !== "privat" && parent !== "projects") throw new UsageError("--parent must be privat or projects");
    return { id, body: { action: "new_project", name: values.new, parent, git_init: values["git-init"] === true } };
  }
  return { id, body: { action: "dismiss" } };
}

const StoredProposalSchema = z.object({ root: z.string(), file: z.string(), revision: z.string(), text: z.string() });

// Where the dry run keeps its proposal for one root, list and file, so --apply saves exactly what was reviewed.
function proposalPath(root: string, list: string, file: string | undefined): string {
  const key = createHash("sha256").update(JSON.stringify([root, list, file ?? null])).digest("hex").slice(0, 32);
  return join(resolveRuntimeDirs().stateDir, "list-tidy", `${key}.json`);
}

function readProposal(path: string): z.infer<typeof StoredProposalSchema> | null {
  try {
    return StoredProposalSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

// The dry run prints the cleanup diff and stores the proposal; --apply saves that stored proposal under an edit lease at its revision.
async function tidyList(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { root: { type: "string" }, todos: { type: "boolean" }, file: { type: "string" }, apply: { type: "boolean" } } });
  if (!values.root?.startsWith("/")) throw new UsageError("--root must be an absolute path");
  if (values.file !== undefined && !values.todos) throw new UsageError("--file needs --todos");
  const list = values.todos ? "todos" : "wishes";
  const stored = proposalPath(values.root, list, values.file);
  if (!values.apply) {
    rmSync(stored, { force: true });
    const body = { root: values.root, list, ...(values.file === undefined ? {} : { file: values.file }) };
    const proposal = await request(ListTidyResponseSchema, "POST", "/api/lists/tidy", body);
    if (!proposal.changed) {
      process.stdout.write(`${proposal.file}: already tidy\n`);
      return 0;
    }
    mkdirSync(join(stored, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(stored, JSON.stringify({ root: values.root, file: proposal.file, revision: proposal.revision, text: proposal.text }), { mode: 0o600 });
    process.stdout.write(`${proposal.diff}Dry run: nothing written. Re-run with --apply to save this proposal.\n`);
    return 0;
  }
  const proposal = readProposal(stored);
  if (!proposal) throw new CliError("No reviewed proposal for this list; run the dry run first");
  const session = crypto.randomUUID();
  const base = list === "todos" ? "/api/todos" : "/api/chat-wishes";
  const ok = z.looseObject({});
  await request(ok, "POST", `${base}/edit/begin`, { root: values.root, session });
  try {
    const save = { root: values.root, session, revision: proposal.revision, text: proposal.text, ...(values.file === undefined ? {} : { file: values.file }) };
    await request(z.object({ revision: z.string() }), "POST", `${base}/file`, save);
  } finally {
    await request(ok, "POST", `${base}/edit/end`, { root: values.root, session }).catch(() => {});
  }
  rmSync(stored, { force: true });
  process.stdout.write(`Saved ${proposal.file}.\n`);
  return 0;
}

const WishesSnapshotSchema = z.object({
  projects: z.array(z.looseObject({
    root: z.string(),
    list: z.looseObject({
      revision: z.string().nullable().optional(),
      sections: z.array(z.looseObject({
        wishes: z.array(z.looseObject({ id: z.string(), line: z.number(), textMd: z.string(), category: z.string().optional(), snoozable: z.boolean().optional() })),
      })).optional(),
    }),
  })),
});

const CATEGORY_CHUNK = 100;

type WishRow = { id: string; line: number; textMd: string; category?: string; snoozable?: boolean };
export type CategoryTarget = { kind: "wish"; id: string; text: string } | { kind: "todo"; id: string; file: string | undefined; text: string };

// The uncategorized items an edit can tag; a wish needs its own PA id, a to-do an editable file.
export function categoryTargets(wishes: readonly WishRow[], todos: readonly TodoItem[]): CategoryTarget[] {
  return [
    ...wishes.filter((wish) => !wish.category && wish.snoozable).map((wish) => ({ kind: "wish" as const, id: wish.id, text: wish.textMd })),
    ...todos.filter((todo) => !todo.category && todo.editable !== false).map((todo) => ({ kind: "todo" as const, id: todo.id, file: todo.file, text: todo.text })),
  ];
}

// Asks PA for each uncategorized item's category, then sets it one item at a time under edit leases, rereading the lists for fresh revisions.
export async function categorizeLists(args: string[], request: typeof requestBackend = requestBackend): Promise<number> {
  const { values } = parseArgs({ args, options: { root: { type: "string" }, "dry-run": { type: "boolean" } } });
  const root = values.root;
  if (!root?.startsWith("/")) throw new UsageError("--root must be an absolute path");
  const readWishes = async () =>
    (await request(WishesSnapshotSchema, "GET", "/api/chat-wishes")).projects.find((project) => project.root === root);
  const readTodos = async () =>
    (await request(TodosResponseSchema, "GET", "/api/todos")).projects.find((project) => project.root === root && project.state === "ready");
  const wishes = (await readWishes())?.list.sections?.flatMap((section) => section.wishes) ?? [];
  const targets = categoryTargets(wishes, (await readTodos())?.items ?? []);
  const unmarked = wishes.filter((wish) => !wish.category && !wish.snoozable).length;
  const found = new Map<number, ItemCategory>();
  for (let at = 0; at < targets.length; at += CATEGORY_CHUNK) {
    const items = targets.slice(at, at + CATEGORY_CHUNK).map((target, index) => ({ key: String(at + index), text: target.text.slice(0, 2000) }));
    const { categories } = await request(ListCategorizeResponseSchema, "POST", "/api/lists/categorize", { items }, 6 * 60_000);
    for (const { key, category } of categories) if (category) found.set(Number(key), category);
  }
  const label = (text: string) => text.replace(/\s+/g, " ").slice(0, 100);
  if (values["dry-run"]) {
    targets.forEach((target, index) => process.stdout.write(`${(found.get(index) ?? "-").padEnd(9)} ${label(target.text)}\n`));
  } else {
    const session = crypto.randomUUID();
    const ok = z.looseObject({});
    const leases = [
      ...(targets.some((target) => target.kind === "wish") ? ["/api/chat-wishes"] : []),
      ...(targets.some((target) => target.kind === "todo") ? ["/api/todos"] : []),
    ];
    let done = 0;
    const failures: string[] = [];
    try {
      for (const base of leases) await request(ok, "POST", `${base}/edit/begin`, { root, session });
      for (const [index, category] of found) {
        const target = targets[index]!;
        try {
          if (target.kind === "wish") {
            const project = await readWishes();
            const wish = project?.list.sections?.flatMap((section) => section.wishes).find((item) => item.id === target.id);
            if (!wish) throw new CliError("no longer in the list");
            const edit = { type: "set", line: wish.line, textMd: wish.textMd, category };
            await request(ok, "POST", "/api/chat-wishes/items", { root, session, revision: project?.list.revision ?? null, edit });
          } else {
            const todo = (await readTodos())?.items.find((item) => item.id === target.id && item.file === target.file);
            const revision = todo?.itemRevision ?? todo?.fileRevision;
            if (!todo || !revision) throw new CliError("no longer in the list");
            const edit = { type: "set", line: todo.line, current: todo.text, category };
            await request(ok, "POST", "/api/todos/items", { root, session, revision, ...(todo.file ? { file: todo.file } : {}), edit });
          }
          done++;
        } catch (error) {
          failures.push(`${label(target.text)}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      for (const base of leases) await request(ok, "POST", `${base}/edit/end`, { root, session }).catch(() => {});
    }
    for (const failure of failures) process.stderr.write(`Not categorized: ${failure}\n`);
    process.stdout.write(`Categorized ${done} of ${targets.length} items.\n`);
  }
  if (unmarked > 0) process.stdout.write(`${unmarked} wishes have no PA id yet, so they can't take a category until PA adopts the file.\n`);
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  const [group, command, ...rest] = argv;
  if (argv.length === 1 && (group === "--help" || group === "-h" || group === "help")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (group === "work") return workCommand(argv.slice(1));
  if (group === "health" && command === undefined) {
    print(await request(HealthResponseSchema, "GET", "/api/health", undefined, 5000));
    return 0;
  }
  if (group === "voice" && command === "dispatch") {
    const { values } = parseArgs({ args: rest, options: { text: { type: "string" } } });
    if (!values.text?.trim()) throw new UsageError("--text is required");
    const result = await request(VoiceDispatchResponseSchema, "POST", "/api/voice/dispatch", { text: values.text });
    print(result);
    return result.status === "rejected" ? 1 : 0;
  }
  if (group === "voice" && command === "launch") return launch(rest);
  if (group === "meetings" && command === "sync") {
    const { values } = parseArgs({ args: rest, options: { "note-id": { type: "string" }, force: { type: "boolean" } } });
    const noteId = values["note-id"] === undefined ? undefined : Number(values["note-id"]);
    if (noteId !== undefined && (!Number.isSafeInteger(noteId) || noteId <= 0)) throw new UsageError("--note-id must be a positive integer");
    const body: Partial<MeetingsSyncRequest> = { forceResync: values.force === true, ...(noteId === undefined ? {} : { noteId }) };
    print(await request(MeetingsSyncResponseSchema, "POST", "/api/meetings/sync", body));
    return 0;
  }
  if (group === "meetings" && command === "dry-run") {
    const { values } = parseArgs({ args: rest, options: { limit: { type: "string" } } });
    const body = MeetingsDryRunSchema.safeParse(values.limit === undefined ? {} : { limit: Number(values.limit) });
    if (!body.success) throw new UsageError("--limit must be a positive integer");
    const { results } = await request(MeetingsDryRunResponseSchema, "POST", "/api/meetings/dry-run", body.data);
    const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
    const header = ["Title", "Decision", "Project", "Confidence"];
    const rows = [header, ...results.map(({ title, decision, projectId, confidence }) =>
      [title.replace(/[\x00-\x1f\x7f]/g, " "), decision, projectId ?? "", percent.format(confidence)])];
    const widths = header.map((label, i) => rows.reduce((width, row) => Math.max(width, row[i]?.length ?? 0), label.length));
    for (const row of rows) process.stdout.write(`${row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd()}\n`);
    return 0;
  }
  if (group === "lists" && command === "tidy") return tidyList(rest);
  if (group === "lists" && command === "categorize") return categorizeLists(rest);
  if (group === "triage" && command === "apply") {
    const { id, body } = triageRequest(rest);
    print(await request(z.looseObject({ status: z.string().optional() }), "POST", `/api/triage/${encodeURIComponent(id)}/apply`, body));
    return 0;
  }
  throw new UsageError("Unknown command");
}

if (import.meta.main) {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`pa: ${error.message}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`pa: ${error instanceof Error ? error.message : "invalid arguments"}\n${USAGE}\n`);
      process.exitCode = 2;
    }
  }
}
