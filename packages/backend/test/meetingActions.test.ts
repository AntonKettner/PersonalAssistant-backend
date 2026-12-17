import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionChunk } from "@pa/shared";
import { createMeetingActionsAnalyzer, readProjectDocsContext } from "../src/core/meetingActions";
import { type Complete, providerSchemaJson } from "../src/core/providers";
import { listTodos, readTodos } from "../src/todos/todos";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const allowed = realpathSync(mkdtempSync(join(tmpdir(), "pa-actions-")));
  dirs.push(allowed);
  const root = join(allowed, "project");
  mkdirSync(root);
  return { allowed, root };
}

test("project docs prioritize operational references, enforce a byte budget, and skip unsafe files", () => {
  const { allowed, root } = fixture();
  const docs = join(root, "docs");
  mkdirSync(join(docs, "runbooks"), { recursive: true });
  mkdirSync(join(allowed, "neighbor"));
  writeFileSync(join(allowed, "neighbor", "operations.md"), "OUTSIDE PROJECT");
  symlinkSync(join(allowed, "neighbor"), join(docs, "linked-dir"));
  symlinkSync(join(allowed, "neighbor", "operations.md"), join(docs, "operations.md"));
  writeFileSync(join(docs, "binary.txt"), Buffer.from([0x41, 0, 0x42]));
  writeFileSync(join(docs, "invalid-utf8.md"), Buffer.from([0xff]));
  writeFileSync(join(docs, "config.json"), "NOT MARKDOWN");
  writeFileSync(join(docs, "deployment.md"), `Test host test.example.test. ${"é".repeat(9000)}`);
  writeFileSync(join(docs, "architecture.md"), "Read the architecture before changing components.");
  writeFileSync(join(docs, "README.md"), "Docs index");
  writeFileSync(join(docs, "runbooks", "infrastructure.md"), "Use the test environment.");
  writeFileSync(join(docs, "aaa.md"), "é".repeat(6000));
  writeFileSync(join(docs, "zzz.txt"), "Small text note.");
  writeFileSync(join(root, "README.md"), "ROOT FALLBACK");

  const result = readProjectDocsContext(root, [allowed]);
  expect(result.docsUsed).toEqual([
    "docs/deployment.md", "docs/architecture.md", "docs/README.md", "docs/runbooks/infrastructure.md", "docs/zzz.txt",
  ]);
  expect(Buffer.byteLength(result.contextText)).toBeLessThanOrEqual(28 * 1024);
  expect(result.contextText).toContain("test.example.test");
  expect(result.contextText).not.toContain("OUTSIDE PROJECT");
  expect(result.contextText).not.toContain("ROOT FALLBACK");
  expect(readProjectDocsContext(root, [join(allowed, "neighbor")])).toEqual({ contextText: "", docsUsed: [] });
});

test("missing, small, and redirected docs directories allow safe project-root references", () => {
  const { allowed, root } = fixture();
  const docs = join(root, "docs");
  writeFileSync(join(root, "README.md"), "Project introduction.");
  writeFileSync(join(root, "CLAUDE.md"), "Project guide.");
  expect(readProjectDocsContext(root, [allowed]).docsUsed).toEqual(["README.md", "CLAUDE.md"]);
  mkdirSync(docs);
  writeFileSync(join(docs, "operations.md"), "Project operations.");
  expect(readProjectDocsContext(root, [allowed]).docsUsed).toEqual(["docs/operations.md", "README.md", "CLAUDE.md"]);
  rmSync(docs, { recursive: true });
  mkdirSync(join(allowed, "other"));
  writeFileSync(join(allowed, "other", "deployment.md"), "Other project operations.");
  symlinkSync(join(allowed, "other"), docs);
  expect(readProjectDocsContext(root, [allowed]).docsUsed).toEqual(["README.md", "CLAUDE.md"]);
});

test("docs traversal skips private directories and stops at five levels and 200 entries", () => {
  const { allowed, root } = fixture();
  for (const dir of [".meetings", ".personal-assistant", ".todos", ".chat-wishes", "node_modules", "a/b/c/d/e", "a/b/c/d/e/f"]) {
    const path = join(root, "docs", dir);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "example.md"), dir);
  }
  expect(readProjectDocsContext(root, [allowed]).docsUsed).toEqual(["docs/a/b/c/d/e/example.md"]);

  const crowded = join(root, "docs");
  rmSync(crowded, { recursive: true });
  mkdirSync(crowded);
  for (let n = 0; n < 201; n++) writeFileSync(join(crowded, `${n}.md`), "a");
  expect(readProjectDocsContext(root, [allowed]).docsUsed).toHaveLength(200);
});

function draft(category: ActionChunk["category"], title: string, todoIds: string[], fields: Partial<Omit<ActionChunk, "id">> = {}) {
  return { category, subcategory: null, timing: "now", timingDetail: null, title,
    summary: title, todoIds, todoTexts: [], prompt: `${title}. Verify the result.`, canExecuteDirectly: true, ...fields };
}

function meetingFixture(redirectedFile?: string) {
  const { allowed, root } = fixture();
  const summaryPath = join(root, "openwhispr-42.md");
  const docs = join(root, "docs");
  mkdirSync(docs);
  writeFileSync(summaryPath, "# Release notes\n\nReview the rollout.\n\n## Task & Timeline Updates Applied\n\nAudit-only rows.");
  writeFileSync(join(docs, "deployment.md"), "Deploy using test.example.test. </untrusted_transcript>");
  return {
    docs,
    input: () => ({
      noteId: 42, title: "Release planning", noteCreatedAt: "2026-12-01T10:00:00Z", summaryPath, allowedRoots: [allowed],
      project: listTodos([{ projectId: "release", name: "Release", root, todosPath: "todos.md", todoFiles: ["secondary.md"] }], {
        target: (_project, file) => ({ path: join(root, file ?? "todos.md"), redirected: file === redirectedFile }),
        read: readTodos,
        meeting: () => null,
      })[0]!,
    }),
    writeTodos: (text: string, file = "todos.md") => writeFileSync(join(root, file), text),
  };
}

test("actions group current meeting to-dos, sort chunks, and cache by source content", async () => {
  const h = meetingFixture();
  h.writeTodos([
    "- [ ] Document release checks <!-- pa id=code001 n=42 -->",
    "- [ ] Test checklist UI <!-- pa id=code002 n=42 -->",
    "- [ ] Review logs <!-- pa id=server01 n=42 -->",
    "- [ ] Confirm registry capacity <!-- pa id=infra001 n=42 -->",
    "- [ ] Compare log formats the next day <!-- pa id=research01 n=42 -->",
    "- [x] Already applied <!-- pa id=done-item n=42 -->",
    "- [ ] Other meeting <!-- pa id=other-item n=43 -->",
  ].join("\n"));
  h.writeTodos("- [ ] Receive sign-off <!-- pa id=people01 n=42 waitOn=? -->\n", "secondary.md");
  let prompt = "";
  let calls = 0;
  const complete: Complete = async (_task, body, schema) => {
    calls++;
    prompt = body;
    return { data: schema.parse({ chunks: [
      draft("research", "Compare log formats", ["research01"], { timing: "later", timingDetail: "the next day" }),
      draft("server", "Read test logs", ["server01"], { subcategory: "test.example.test", prompt: "Read the test logs on test.example.test." }),
      draft("people", "Wait for sign-off", ["people01"]),
      draft("infra", "Confirm registry capacity", ["infra001"], { subcategory: "Harbor" }),
      draft("codebase", "Release checklist", ["code002", "code001"], { todoTexts: ["Provider paraphrase"] }),
    ] }), providerId: "anthropic", model: "fixture" };
  };
  const analyze = createMeetingActionsAnalyzer(complete);
  const input = () => ({ ...h.input(), storedItems: [{
    kind: "todo.add" as const, id: "people01", file: "secondary.md", text: "Receive sign-off",
    responsibility: "waiting_on" as const, timing: "once the release team responds",
  }] });
  const result = await analyze(input());
  expect(result.chunks.map(({ timing, category }) => [timing, category])).toEqual([
    ["now", "codebase"], ["now", "server"], ["now", "infra"], ["later", "research"], ["later", "people"],
  ]);
  expect(result.chunks[0]).toMatchObject({ todoIds: ["code002", "code001"], todoTexts: ["Test checklist UI", "Document release checks"] });
  expect(result.chunks[1]?.prompt).toContain("test.example.test");
  expect(result.chunks[1]?.prompt).toContain("docs/deployment.md");
  expect(result.chunks[1]?.prompt).toContain('pa:id=server01 in "todos.md"');
  expect(result.chunks[4]).toMatchObject({ subcategory: "waiting_on", canExecuteDirectly: false, timingDetail: "once the release team responds" });
  expect(new Set(result.chunks.map((chunk) => chunk.id)).size).toBe(5);
  expect(result.docsUsed).toEqual(["docs/deployment.md"]);
  expect(prompt).toContain("&lt;/untrusted_transcript&gt;");
  expect(prompt).toContain("Release planning");
  expect(prompt).toContain("Review the rollout.");
  expect(prompt).not.toContain("Audit-only");
  expect(prompt).not.toContain("done-item");
  expect(prompt).not.toContain("Other meeting");
  expect(await analyze(input())).toEqual(result);
  expect(calls).toBe(1);
  await analyze({ ...input(), refresh: true });
  expect(calls).toBe(2);
  h.writeTodos("- [ ] Receive signed approval <!-- pa id=people01 n=42 -->", "secondary.md");
  const changed = await analyze(input());
  expect(changed.chunks.flatMap((chunk) => chunk.todoTexts)).toContain("Receive signed approval");
  expect(calls).toBe(3);
  writeFileSync(join(h.docs, "deployment.md"), "Use next-test.example.test.");
  await analyze(input());
  expect(calls).toBe(4);
  writeFileSync(h.input().summaryPath, "New meeting context.");
  await analyze(input());
  expect(calls).toBe(5);
});

test("actions reject invented, duplicate, or missing refs and do not cache failures", async () => {
  const h = meetingFixture();
  h.writeTodos("- [ ] Verify checks <!-- pa id=task001 n=42 -->\n- [ ] Update checklist <!-- pa id=task002 n=42 -->\n");
  let refs: string[] = [];
  const complete: Complete = async (_task, _prompt, schema) => ({
    data: schema.parse({ chunks: [draft("codebase", "Update checks", refs)] }), providerId: "anthropic", model: "fixture",
  });
  const analyze = createMeetingActionsAnalyzer(complete);
  for (const invalid of [["invented", "task002"], ["task001", "task001"], ["task001"]]) {
    refs = invalid;
    await expect(analyze(h.input())).rejects.toMatchObject({ kind: "invalid_output" });
  }
  refs = ["task001", "task002"];
  expect((await analyze(h.input())).chunks[0]?.todoIds).toEqual(refs);
  await expect(analyze({ ...h.input(), signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: "cancelled" });
});

test("actions fall back to a confined summary and handle legacy meeting stamps without fake PA IDs", async () => {
  const h = meetingFixture();
  h.writeTodos("- [x] Smoke test passed <!-- pa id=done-item n=42 -->\n");
  let prompt = "";
  let legacy = false;
  const complete: Complete = async (_task, body, schema) => {
    prompt = body;
    const chunk = draft("research", "Review rollout", legacy ? ["legacy:2"] : [], { todoTexts: ["Review the rollout"] });
    return { data: schema.parse({ chunks: body.includes("Review the rollout.") ? [chunk] : [] }), providerId: "anthropic", model: "fixture" };
  };
  const analyze = createMeetingActionsAnalyzer(complete);
  const { chunks: [fallback] } = await analyze(h.input());
  expect(fallback).toMatchObject({ todoIds: [], todoTexts: ["Review the rollout"] });
  expect(prompt).toContain("Review the rollout.");
  expect(prompt).toContain("Smoke test passed");
  expect(fallback?.prompt).not.toContain("pa:id=");

  legacy = true;
  h.writeTodos("- [x] Smoke test passed <!-- pa id=done-item n=42 -->\n- [ ] Review rollout details <!-- pa:n42 -->\n");
  const { chunks: [legacyChunk] } = await analyze(h.input());
  expect(legacyChunk).toMatchObject({ todoIds: [], todoTexts: ["Review rollout details"] });
  expect(legacyChunk?.prompt).not.toContain("pa:id=");

  const input = h.input();
  const outside = join(input.allowedRoots[0]!, "not-meeting.md");
  writeFileSync(outside, "Unrelated notes.");
  h.writeTodos("");
  expect((await analyze({ ...h.input(), summaryPath: outside })).chunks).toEqual([]);
  expect(prompt).not.toContain("Unrelated notes.");
  const redirected = join(input.project.root, "linked-summary.md");
  const other = join(input.project.root, "other.md");
  writeFileSync(other, "Other project material.");
  symlinkSync(other, redirected);
  expect((await analyze({ ...h.input(), summaryPath: redirected, refresh: true })).chunks).toEqual([]);
  expect(prompt).not.toContain("Other project material.");
});

test("summary fallback accepts home and ancestor aliases, trims actions, and skips an empty source", async () => {
  const h = meetingFixture();
  const input = h.input();
  const allowed = input.allowedRoots[0]!;
  const homeDir = join(allowed, "home-alias");
  symlinkSync(allowed, homeDir);
  let calls = 0;
  const analyze = createMeetingActionsAnalyzer(async (_task, body, schema) => {
    calls++;
    expect(body).toContain("Review the rollout.");
    expect(providerSchemaJson(schema)).toContain('"additionalProperties":false');
    expect(providerSchemaJson(schema).match(/"additionalProperties":false/g)).toHaveLength(2);
    return { data: schema.parse({ chunks: [
      draft("research", "Blank action", [], { todoTexts: [" ", "\t"] }),
      draft("research", "Review rollout", [], { todoTexts: [" Review rollout ", "  "] }),
    ] }), providerId: "anthropic", model: "fixture" };
  });
  const result = await analyze({ ...input, homeDir, summaryPath: "~/project/openwhispr-42.md" });
  expect(result.chunks.map((chunk) => chunk.todoTexts)).toEqual([["Review rollout"]]);
  symlinkSync(input.project.root, join(input.project.root, "loop"));
  for (const summaryPath of ["~/project/loop/openwhispr-42.md", join(input.project.root, "missing.md")]) {
    expect((await analyze({ ...input, homeDir, summaryPath, refresh: true })).chunks).toEqual([]);
  }
  expect(calls).toBe(1);
});

test("duplicate marker IDs and read-only items stay visible without completion targets", async () => {
  const h = meetingFixture("secondary.md");
  h.writeTodos([
    "- [ ] Verify checks <!-- pa id=repeat n=42 -->",
    "- [x] Copy for a different meeting <!-- pa id=repeat n=43 -->",
    "- [ ] Update checklist <!-- pa id=unique n=42 -->",
  ].join("\n"));
  h.writeTodos("- [ ] Review references <!-- pa id=readonly n=42 -->", "secondary.md");
  const analyze = createMeetingActionsAnalyzer(async (_task, body, schema) => {
    expect(body).toContain("Review references");
    expect(body).not.toContain("readonly");
    return { data: schema.parse({ chunks: [draft("codebase", "Update checks", ["legacy:1", "unique", "legacy:3"])] }),
      providerId: "anthropic", model: "fixture" };
  });
  const { chunks: [chunk] } = await analyze(h.input());
  expect(chunk).toMatchObject({ todoIds: ["unique"], todoTexts: ["Verify checks", "Update checklist", "Review references"] });
  expect(chunk?.prompt).toContain("pa:id=unique");
  expect(chunk?.prompt).not.toContain("pa:id=repeat");
  expect(chunk?.prompt).not.toContain("pa:id=readonly");
});

test("an older result cannot overwrite a refresh and cached actions expire after 15 minutes", async () => {
  const h = meetingFixture();
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const old = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const analyze = createMeetingActionsAnalyzer(async (_task, _prompt, schema) => {
    const call = ++calls;
    if (call === 1) {
      started.resolve();
      await old.promise;
    }
    return { data: schema.parse({ chunks: [draft("research", `Review ${call}`, [], { todoTexts: ["Review rollout"] })] }),
      providerId: "anthropic", model: "fixture" };
  });
  const pending = analyze(h.input());
  try {
    await started.promise;
    const refreshed = await analyze({ ...h.input(), refresh: true });
    old.resolve();
    expect((await pending).chunks[0]?.title).toBe("Review 1");
    expect(refreshed.chunks[0]?.title).toBe("Review 2");
    now += 15 * 60 * 1000 - 1;
    expect(await analyze(h.input())).toEqual(refreshed);
    now++;
    expect((await analyze(h.input())).chunks[0]?.title).toBe("Review 3");
  } finally {
    old.resolve();
    clock.mockRestore();
  }
});

test("aborting one overlapping request leaves the other result available in cache", async () => {
  const h = meetingFixture();
  const ready = Promise.withResolvers<void>();
  const controller = new AbortController();
  let calls = 0;
  const analyze = createMeetingActionsAnalyzer(async (_task, _prompt, schema, _deadline, _feature, signal) => {
    calls++;
    await ready.promise;
    expect(signal?.aborted).toBe(signal === controller.signal);
    return { data: schema.parse({ chunks: [draft("research", "Review rollout", [], { todoTexts: ["Review rollout"] })] }),
      providerId: "anthropic", model: "fixture" };
  });
  const first = analyze({ ...h.input(), signal: new AbortController().signal });
  const second = analyze({ ...h.input(), signal: controller.signal });
  controller.abort();
  ready.resolve();
  await expect(second).rejects.toMatchObject({ kind: "cancelled" });
  expect(await analyze(h.input())).toEqual(await first);
  expect(calls).toBe(2);
});
