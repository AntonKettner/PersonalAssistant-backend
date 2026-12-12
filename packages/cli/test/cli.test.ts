import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { categorizeLists, categoryTargets } from "../src/main";

const cli = join(import.meta.dir, "../src/main.ts");
const backendEntry = join(import.meta.dir, "../../backend/src/main.ts");
const root = mkdtempSync(join(tmpdir(), "pa-cli-"));
const env = { PATH: process.env.PATH ?? "", HOME: root, PA_CONFIG_DIR: join(root, "config"), PA_STATE_DIR: join(root, "state") };
let backend: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">> | undefined;

function script(name: string, body: string) {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return path;
}

async function pa(args: string[], extraEnv: Record<string, string> = {}, baseEnv: Record<string, string> = env) {
  const child = Bun.spawn([process.execPath, cli, ...args], { env: { ...baseEnv, ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

beforeAll(async () => {
  mkdirSync(join(root, "config"));
  const dbPath = join(root, "openwhispr.db");
  using source = new Database(dbPath);
  source.exec(`
    CREATE TABLE folders (id INTEGER, name TEXT, space_id INTEGER, account_id TEXT, deleted_at TEXT);
    CREATE TABLE notes (id INTEGER, title TEXT, content TEXT, enhanced_content TEXT, transcript TEXT, note_type TEXT,
      folder_id INTEGER, space_id INTEGER, account_id TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE speaker_mappings (note_id INTEGER, speaker_id TEXT, display_name TEXT);
    INSERT INTO folders VALUES (1, 'Meetings', NULL, NULL, NULL);
    INSERT INTO notes VALUES (1, '[personal] Fixture meeting', '', '', 'private transcript',
      'meeting', 1, NULL, NULL, '2026-01-01', '2026-01-01', NULL);
  `);
  const claude = script("fake-claude", 'pwd -P\nprintf "%s\\n" "$@"\necho "suppress=${PA_TALKBACK_SUPPRESS:-unset}"');
  const osascript = script("fake-osascript", 'for last in "$@"; do :; done\nprintf "%s" "$last" > "$(dirname "$0")/terminal-command"');
  writeFileSync(join(root, "config", "config.yaml"), JSON.stringify({
    version: 1, roots: { privat: root }, openwhispr: { db_path: dbPath }, providers: { definitions: { anthropic: { cli_path: claude } } }, threads: { t3_cli: join(root, "no-t3") },
  }));
  backend = Bun.spawn([process.execPath, backendEntry], {
    env: { ...env, PA_TEST_MODE: "1", PA_TEST_OSASCRIPT: osascript, PA_BIN: cli }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const { value } = await backend.stdout.getReader().read();
  expect(JSON.parse(new TextDecoder().decode(value))).toMatchObject({ socket: join(root, "state", "pa.sock") });
});

afterAll(async () => {
  backend?.kill("SIGTERM");
  await backend?.exited;
  rmSync(root, { recursive: true, force: true });
});

test("pa health reports the running backend", async () => {
  const result = await pa(["health"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, pid: backend?.pid });
});

test("pa voice dispatch launches Terminal and pa voice launch consumes once", async () => {
  const dispatched = await pa(["voice", "dispatch", "--text", "computer: open notes"]);
  expect(dispatched.code).toBe(0);
  expect(JSON.parse(dispatched.stdout)).toEqual({ route: null, status: "launched", message: "Opening Terminal for computer use" });
  const command = readFileSync(join(root, "terminal-command"), "utf8");
  const parts = /^'(.+)' voice launch --socket '(.+)' ([0-9a-f-]{36})$/.exec(command);
  expect(parts?.[1]).toBe(cli);
  expect(parts?.[2]).toBe(join(root, "state", "pa.sock"));
  const id = parts?.[3] ?? "";

  const terminalEnv = { PATH: process.env.PATH ?? "", HOME: join(root, "terminal-home"), PA_TALKBACK_SUPPRESS: "1" };
  const withoutSocket = await pa(["voice", "launch", id], {}, terminalEnv);
  expect(withoutSocket.stderr).toContain("not reachable");
  const launched = await pa(["voice", "launch", "--socket", parts?.[2] ?? "", id], {}, terminalEnv);
  expect(launched.code).toBe(0);
  expect(launched.stdout.trim().split("\n")).toEqual([realpathSync(root), "--model", "claude-opus-5-5", "--", "open notes", "suppress=unset"]);
  const again = await pa(["voice", "launch", id]);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain("Unknown or expired launch");
});

test("pa meetings sync and triage apply talk to the API", async () => {
  const sync = await pa(["meetings", "sync", "--note-id", "3", "--force"]);
  expect(sync.code).toBe(0);
  expect(JSON.parse(sync.stdout)).toEqual({ scanned: 0, processed: [], triage: [], skipped: [] });
  const triage = await pa(["triage", "apply", "missing", "--dismiss"]);
  expect(triage.code).toBe(1);
  expect(triage.stderr).toContain("Unknown triage item");
});

test("pa meetings dry-run prints only the result table and validates --limit", async () => {
  const result = await pa(["meetings", "dry-run", "--limit", "1"]);
  expect(result.code).toBe(0);
  expect(result.stdout.trimEnd().split("\n")).toEqual([
    expect.stringMatching(/^Title\s+Decision\s+Project\s+Confidence$/),
    expect.stringMatching(/^\[personal\] Fixture meeting\s+auto\s+personal\s+100%$/),
  ]);
  expect(result.stdout).not.toContain("private transcript");
  expect((await pa(["meetings", "dry-run", "--limit", "-1"])).code).toBe(2);
});

test("pa lists tidy validates its flags and reports an unknown project root", async () => {
  expect((await pa(["lists", "tidy", "--root", "relative"])).code).toBe(2);
  expect((await pa(["lists", "tidy", "--root", "/abs", "--file", ".todos/x.md"])).code).toBe(2);
  const unknown = await pa(["lists", "tidy", "--root", join(root, "nowhere"), "--todos"]);
  expect(unknown.code).toBe(1);
  expect(unknown.stderr).toContain("Unknown project root");
});

test("pa lists tidy --apply saves only a stored dry-run proposal", async () => {
  const project = join(root, "tidy-project");
  const missing = await pa(["lists", "tidy", "--root", project, "--apply"]);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("run the dry run first");
  const failed = await pa(["lists", "tidy", "--root", project]);
  expect(failed.code).toBe(1);
  expect((await pa(["lists", "tidy", "--root", project, "--apply"])).stderr).toContain("run the dry run first");
  const key = createHash("sha256").update(JSON.stringify([project, "wishes", null])).digest("hex").slice(0, 32);
  const stored = join(root, "state", "list-tidy", `${key}.json`);
  mkdirSync(join(root, "state", "list-tidy"), { recursive: true });
  writeFileSync(stored, JSON.stringify({ root: project, file: ".chat-wishes/wishes.md", revision: "r1", text: "# Chat wishes\n" }));
  const applied = await pa(["lists", "tidy", "--root", project, "--apply"]);
  expect(applied.code).toBe(1);
  expect(applied.stderr).not.toContain("run the dry run first");
  expect(existsSync(stored)).toBe(true);
});

test("categoryTargets tags only items an edit can take, keyed by kind, id and file", () => {
  const long = "Renew the TLS certificate for the staging cluster before it expires at the end of next week";
  const targets = categoryTargets(
    [{ id: "aaaa1111", line: 3, textMd: "Export", snoozable: true }, { id: "wish-4", line: 4, textMd: "Unmarked" }, { id: "bbbb2222", line: 5, textMd: "Done", category: "app", snoozable: true }],
    [
      { id: `12:${long}`, line: 12, text: long, status: "open", done: false, note: null, linkedWishIds: [], wishCoverage: "full", source: null, file: "a.md" },
      { id: `12:${long}`, line: 12, text: long, status: "open", done: false, note: null, linkedWishIds: [], wishCoverage: "full", source: null, file: "b.md", editable: false },
    ],
  );
  expect(targets).toEqual([{ kind: "wish", id: "aaaa1111", text: "Export" }, { kind: "todo", id: `12:${long}`, file: "a.md", text: long }]);
});

test("categorizeLists sets each found category on its own item, leases only lists it edits, and goes on past a vanished item", async () => {
  const project = "/projects/alpha";
  const todo = (line: number, text: string, file = "a.md") => ({ id: `${line}:${text}`, line, text, status: "open", done: false, note: null, linkedWishIds: [], wishCoverage: "full", source: null, file, fileRevision: `r${line}` });
  let todos = [todo(1, "Renew the certificate"), todo(2, "Ask Ana"), todo(1, "Renew the certificate", "b.md")];
  const calls: [string, unknown][] = [];
  const fake = (async (_schema: unknown, method: string, path: string, body?: unknown) => {
    calls.push([`${method} ${path}`, body]);
    if (path === "/api/chat-wishes") return { projects: [] };
    if (path === "/api/todos") return { version: 1, observedAt: "", projects: [{ projectId: "alpha", name: "alpha", root: project, path: "", state: "ready", revision: null, editable: true, items: todos }] };
    if (path === "/api/lists/categorize") {
      const { items } = body as { items: { key: string }[] };
      return { categories: items.map(({ key }) => ({ key, category: ["infra", "people", "app"][Number(key)] })) };
    }
    if (path === "/api/todos/items") todos = todos.filter((item) => item.text !== "Ask Ana");
    return {};
  }) as unknown as Parameters<typeof categorizeLists>[1];
  expect(await categorizeLists(["--root", project], fake)).toBe(0);
  const posts = calls.filter(([call]) => call.startsWith("POST"));
  expect(posts.map(([call]) => call)).toEqual(["POST /api/lists/categorize", "POST /api/todos/edit/begin", "POST /api/todos/items", "POST /api/todos/items", "POST /api/todos/edit/end"]);
  const edits = posts.filter(([call]) => call === "POST /api/todos/items").map(([, body]) => body as { file: string; edit: { line: number; category: string } });
  expect(edits.map(({ file, edit }) => [file, edit.line, edit.category])).toEqual([["a.md", 1, "infra"], ["b.md", 1, "app"]]);
});

test("pa --help prints usage and exits 0 without a backend", async () => {
  const help = await pa(["--help"], { PA_STATE_DIR: join(root, "nowhere") });
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("pa voice dispatch");
});

test("usage errors exit 2 and an unreachable backend exits 1", async () => {
  expect((await pa(["triage", "apply", "x"])).code).toBe(2);
  expect((await pa(["triage", "apply", "x", "--dismiss", "--attach", "alpha"])).code).toBe(2);
  expect((await pa(["voice", "dispatch"])).code).toBe(2);
  expect((await pa(["voice", "launch", "not-a-uuid"])).code).toBe(2);
  expect((await pa(["meetings", "sync", "--note-id", "0"])).code).toBe(2);
  const down = await pa(["health"], { PA_STATE_DIR: join(root, "nowhere") });
  expect(down.code).toBe(1);
  expect(down.stderr).toContain("not reachable");
});
