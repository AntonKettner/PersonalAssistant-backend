import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Secrets, type SseEvent } from "@pa/shared";
import { loadValidated } from "@pa/shared/paths";
import { createVoiceDispatcher, type DispatchPlan, LAUNCH_TTL_MS, planDispatch, terminalScriptArgs } from "../src/voice/dispatch";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

type SetupOptions = { paBin?: string; claude?: string | null; status?: number; socketPath?: string; hang?: boolean };

function setup(secrets: Secrets = {}, options: SetupOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "pa-voice-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const alpha = join(root, "alpha");
  mkdirSync(alpha);
  const settings = loadValidated({ version: 1, roots: { privat: root } }, { version: 1, routes: [
    { id: "alpha", name: "Alpha Project", root_path: alpha, tags: ["web"], t3_project_hint: "alpha-hint" },
    { id: "alpha-mobile", root_path: join(root, "alpha-mobile") },
  ] }, root);
  let time = 1000;
  const scripts: string[][] = [];
  const posts: { url: string; init: RequestInit }[] = [];
  const events: SseEvent[] = [];
  let osascriptOk = true;
  const aborted: boolean[] = [];
  const hang = (signal: AbortSignal | null | undefined) => new Promise<never>(() => {
    signal?.addEventListener("abort", () => aborted.push(true));
  });
  const socketPath = options.socketPath ?? join(root, "state", "pa.sock");
  const dispatcher = createVoiceDispatcher({
    settings: () => settings, secrets: () => secrets, homeDir: root, now: () => time, socketPath, deadlineMs: 100,
    paBin: () => options.paBin ?? "/opt/pa tools/bin/pa",
    resolveCli: () => options.claude === undefined ? "/usr/local/bin/claude" : options.claude,
    notify: (event) => events.push(event),
    osascript: async (args, signal) => {
      scripts.push(args);
      return options.hang ? hang(signal) : osascriptOk;
    },
    fetch: async (url, init) => {
      posts.push({ url, init });
      return options.hang ? hang(init.signal) : new Response(null, { status: options.status ?? 202 });
    },
  });
  const launchId = () => / (\S+)$/.exec(scripts.at(-1)?.at(-1) ?? "")?.[1] ?? "";
  return {
    root, alpha, settings, dispatcher, scripts, posts, events, launchId, socketPath, aborted,
    advance: (ms: number) => { time += ms; },
    failOsascript: () => { osascriptOk = false; },
  };
}

describe("prefix router", () => {
  const { settings } = setup();
  const table: [string, DispatchPlan["kind"], Record<string, unknown>][] = [
    ["computer: open Safari", "computer_use", { prompt: "open Safari" }],
    ["Screen, check the build", "computer_use", { prompt: "check the build" }],
    ["hey Bildschirm: öffne die Notizen", "computer_use", { prompt: "öffne die Notizen" }],
    ["OK desktop, tidy up", "computer_use", { prompt: "tidy up" }],
    ["Screen recording is broken", "fallback", { message: "Screen recording is broken" }],
    ["computer open safari", "fallback", { message: "computer open safari" }],
    ["okay computer: hi", "fallback", { message: "okay computer: hi" }],
    ["thread release notes: ship it", "thread", { query: "release notes", message: "ship it", route: undefined }],
    ["Thread alpha, fix login", "thread", { query: "alpha", message: "fix login" }],
    ["alpha: fix login", "project", { message: "fix login" }],
    ["Alpha Project, deploy", "project", { message: "deploy" }],
    ["alpha-mobile: build", "project", { message: "build" }],
    ["hey web: tweak css", "project", { message: "tweak css" }],
    ["alphabet: soup", "fallback", { message: "alphabet: soup" }],
    ["hey, wie wird das Wetter", "fallback", { message: "wie wird das Wetter" }],
  ];
  for (const [text, kind, fields] of table) {
    test(`"${text}" -> ${kind}`, () => {
      const plan = planDispatch(text, settings);
      expect(plan.kind).toBe(kind);
      expect(plan).toMatchObject(fields);
    });
  }

  test("longest alias wins and thread queries resolve to a unique route", () => {
    const mobile = planDispatch("alpha-mobile: build", settings);
    expect(mobile.kind === "project" && mobile.route.id).toBe("alpha-mobile");
    const named = planDispatch("alpha project: deploy", settings);
    expect(named.kind === "project" && named.route.id).toBe("alpha");
    const thread = planDispatch("thread mobile: build", settings);
    expect(thread.kind === "thread" && thread.route?.id).toBe("alpha-mobile");
    const ambiguous = planDispatch("thread alp: build", settings);
    expect(ambiguous.kind === "thread" && ambiguous.route).toBe(undefined);
  });
});

describe("dispatcher", () => {
  test("without webhook, a project alias launches Terminal with only the pa path and a uuid", async () => {
    const h = setup();
    const result = await h.dispatcher.dispatch("alpha: fix the 'login' \"bug\"; rm -rf ~");
    expect(result).toEqual({ route: "alpha", status: "launched", message: "Opening Terminal Claude in Alpha Project" });
    expect(h.scripts).toHaveLength(1);
    const id = h.launchId();
    expect(h.scripts[0]).toEqual(terminalScriptArgs(`'/opt/pa tools/bin/pa' voice launch --socket '${h.socketPath}' ${id}`));
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.scripts[0]?.join(" ")).not.toContain("login");
    expect(h.posts).toHaveLength(0);
    expect(h.events).toEqual([{ type: "hud.alert", message: result.message, level: "info" }]);
    expect(h.dispatcher.consume(id)).toEqual({
      argv: ["/usr/local/bin/claude", "--model", "claude-opus-5-5", "--", "fix the 'login' \"bug\"; rm -rf ~"], cwd: realpathSync(h.alpha),
    });
    expect(h.dispatcher.consume(id)).toBe("unknown");
  });

  test("computer use always launches at roots.privat, even with a webhook", async () => {
    const h = setup({ t3_webhook_url: "https://t3.example.test/hook", t3_webhook_secret: "s" });
    const result = await h.dispatcher.dispatch("hey screen: check mail");
    expect(result.status).toBe("launched");
    expect(h.posts).toHaveLength(0);
    expect(h.dispatcher.consume(h.launchId())).toMatchObject({ cwd: realpathSync(h.root) });
  });

  test("launch entries expire after five minutes", async () => {
    const h = setup();
    await h.dispatcher.dispatch("computer: open notes");
    h.advance(LAUNCH_TTL_MS);
    expect(h.dispatcher.consume(h.launchId())).toBe("unknown");
  });

  test("webhook posts a signed body with thread and project hints", async () => {
    const h = setup({ t3_webhook_url: "https://t3.example.test/hook", t3_webhook_secret: "top-secret" });
    const result = await h.dispatcher.dispatch("thread alpha: ship it");
    expect(result).toEqual({ route: "alpha", status: "queued", message: 'Queued for T3 thread "alpha"' });
    expect(h.scripts).toHaveLength(0);
    const [post] = h.posts;
    const body = String(post?.init.body);
    const headers = new Headers(post?.init.headers);
    expect(post?.url).toBe("https://t3.example.test/hook");
    expect(headers.get("x-pa-signature")).toBe(`sha256=${createHmac("sha256", "top-secret").update(body).digest("hex")}`);
    expect(JSON.parse(body)).toMatchObject({
      event: "voice_dispatch", timestamp: 1000, target_thread_query: "alpha", project_hint: "alpha-hint",
      root_path: h.alpha, message: "ship it",
    });
    expect(JSON.parse(body).replayKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("fallback goes to the webhook without hints", async () => {
    const h = setup({ t3_webhook_url: "https://t3.example.test/hook", t3_webhook_secret: "s" });
    expect((await h.dispatcher.dispatch("remind me to call back")).status).toBe("queued");
    expect(JSON.parse(String(h.posts[0]?.init.body))).toEqual(expect.objectContaining({ message: "remind me to call back" }));
    expect(Object.keys(JSON.parse(String(h.posts[0]?.init.body)))).toEqual(["event", "replayKey", "timestamp", "message"]);
  });

  test("webhook fails closed without a secret and reports non-2xx replies", async () => {
    const closed = setup({ t3_webhook_url: "https://t3.example.test/hook" });
    expect(await closed.dispatcher.dispatch("alpha: deploy")).toEqual({ route: "alpha", status: "rejected", message: "T3 webhook secret is missing" });
    expect(closed.posts).toHaveLength(0);
    expect(closed.scripts).toHaveLength(0);
    const failing = setup({ t3_webhook_url: "https://t3.example.test/hook", t3_webhook_secret: "s" }, { status: 500 });
    expect((await failing.dispatcher.dispatch("alpha: deploy")).message).toBe("T3 webhook returned 500");
  });

  test("rejections never launch Terminal", async () => {
    const unmatched = setup();
    expect((await unmatched.dispatcher.dispatch("thread unknown: hi")).status).toBe("rejected");
    expect((await unmatched.dispatcher.dispatch("alpha:")).message).toBe("Nothing to dispatch");
    expect((await unmatched.dispatcher.dispatch("alpha-mobile: build")).message).toBe("Launch directory does not exist");
    expect(unmatched.scripts).toHaveLength(0);
    expect(unmatched.events.at(-1)?.type === "hud.alert" && unmatched.events.at(-1)).toMatchObject({ level: "error" });
    const noClaude = setup({}, { claude: null });
    expect((await noClaude.dispatcher.dispatch("computer: hi")).message).toBe("Claude CLI not found");
    const quoted = setup({}, { paBin: "/tmp/it's/pa" });
    expect((await quoted.dispatcher.dispatch("computer: hi")).message).toBe("pa CLI not found");
    expect([...noClaude.scripts, ...quoted.scripts]).toHaveLength(0);
  });

  test("a failed Terminal launch drops the pending entry", async () => {
    const h = setup();
    h.failOsascript();
    expect((await h.dispatcher.dispatch("computer: hi")).message).toBe("Terminal launch failed");
    expect(h.dispatcher.consume(h.launchId())).toBe("unknown");
  });

  test("a symlinked route root outside the configured roots is refused at dispatch and at consume", async () => {
    const outside = mkdtempSync(join(tmpdir(), "pa-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const linked = setup();
    rmSync(linked.alpha, { recursive: true });
    symlinkSync(outside, linked.alpha);
    expect(await linked.dispatcher.dispatch("alpha: fix login")).toMatchObject({ status: "rejected", message: "Launch directory is outside the configured roots" });
    expect(linked.scripts).toHaveLength(0);

    const swapped = setup();
    expect((await swapped.dispatcher.dispatch("alpha: fix login")).status).toBe("launched");
    rmSync(swapped.alpha, { recursive: true });
    symlinkSync(outside, swapped.alpha);
    expect(swapped.dispatcher.consume(swapped.launchId())).toBe("unconfined");
  });

  test("the Terminal command carries a quoted socket path and refuses unquotable ones", async () => {
    const spaced = setup({}, { socketPath: "/tmp/pa state/pa.sock" });
    await spaced.dispatcher.dispatch("computer: hi");
    expect(spaced.scripts[0]?.at(-1)).toMatch(/^'\/opt\/pa tools\/bin\/pa' voice launch --socket '\/tmp\/pa state\/pa.sock' [0-9a-f-]{36}$/);
    const quoted = setup({}, { socketPath: "/tmp/it's/pa.sock" });
    expect((await quoted.dispatcher.dispatch("computer: hi")).message).toBe("pa.sock path cannot be passed to Terminal");
    expect(quoted.scripts).toHaveLength(0);
  });

  test("a hanging osascript or webhook is cut off at the dispatch deadline", async () => {
    const terminal = setup({}, { hang: true });
    const started = performance.now();
    expect(await terminal.dispatcher.dispatch("computer: hi")).toMatchObject({ status: "rejected", message: "Timed out opening Terminal" });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(terminal.aborted).toEqual([true]);
    expect(terminal.dispatcher.consume(terminal.launchId())).toBe("unknown");
    const webhook = setup({ t3_webhook_url: "https://t3.example.test/hook", t3_webhook_secret: "s" }, { hang: true });
    expect(await webhook.dispatcher.dispatch("alpha: deploy")).toMatchObject({ status: "rejected", message: "T3 webhook timed out" });
    expect(webhook.aborted).toEqual([true]);
  });
});
