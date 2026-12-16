import { createHmac, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { buildChildEnv, type ProjectRoute, type Secrets, type VoiceDispatchResponse, type VoiceLaunchConsumeResponse } from "@pa/shared";
import { getConfiguredRoots } from "@pa/shared/paths";
import { type CatalogProject } from "../core/catalog";
import { resolveSafePath } from "../core/safety";
import { type Settings } from "../core/settings";
import { type Notify } from "../core/state";
import { threadRoots } from "../threads/binding";
import { ThreadsError, type ThreadService } from "../threads/service";
import { SANDBOX_T3_MESSAGE, T3Error, t3WritesBlocked, type T3Cli } from "../threads/t3";

export const LAUNCH_TTL_MS = 300_000;
export const DISPATCH_DEADLINE_MS = 4000;
export const THREAD_DISPATCH_DEADLINE_MS = 10_000;
export const UNKNOWN_DELIVERY_NOTICE = "may have been delivered — check Threads";
const TITLE_MAX_CHARS = 80;
const QUOTABLE_PATH = /^\/[^'\x00-\x1f\x7f]*$/;

export type DispatchPlan =
  | { kind: "computer_use"; prompt: string }
  | { kind: "thread"; query: string; message: string; route: ProjectRoute | undefined }
  | { kind: "continue"; message: string }
  | { kind: "project"; route: ProjectRoute; message: string }
  | { kind: "fallback"; message: string };

const aliasesOf = (route: ProjectRoute) =>
  [route.id, ...(route.name ? [route.name] : []), ...route.tags].map((alias) => alias.trim().toLowerCase());

const startsWithWord = (text: string, word: string) => text.slice(0, word.length).toLowerCase() === word;

function threadRoute(query: string, routes: readonly ProjectRoute[]): ProjectRoute | undefined {
  const key = query.trim().toLowerCase();
  const exact = routes.find((route) => aliasesOf(route).includes(key));
  if (exact) return exact;
  const partial = routes.filter((route) => aliasesOf(route).some((alias) => alias.includes(key)));
  return partial.length === 1 ? partial[0] : undefined;
}

// Deterministic prefix router per spec 05 §1; never consults a model.
export function planDispatch(text: string, settings: Settings, routes: readonly ProjectRoute[] = settings.routes.routes): DispatchPlan {
  const body = text.trim().replace(/^(?:hey|ok)\b[\s,.!:]*/i, "");
  const prefixes = settings.config.voice.computer_use_prefixes.map((prefix) => prefix.trim().toLowerCase())
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (startsWithWord(body, prefix) && /^[,:]/.test(body.slice(prefix.length))) {
      return { kind: "computer_use", prompt: body.slice(prefix.length + 1).trim() };
    }
  }
  const thread = /^thread\s+([^,:]+?)\s*[,:]\s*([\s\S]*)$/i.exec(body);
  if (thread?.[1] !== undefined) {
    return { kind: "thread", query: thread[1], message: (thread[2] ?? "").trim(), route: threadRoute(thread[1], routes) };
  }
  const resume = /^(?:weiter|continue|noch was)\s*[,:]\s*([\s\S]*)$/i.exec(body);
  if (resume) return { kind: "continue", message: (resume[1] ?? "").trim() };
  const aliases = routes.flatMap((route) => aliasesOf(route).map((alias) => ({ alias, route })))
    .sort((a, b) => b.alias.length - a.alias.length);
  for (const { alias, route } of aliases) {
    const rest = /^\s*[,:]\s*([\s\S]*)$/.exec(body.slice(alias.length));
    if (startsWithWord(body, alias) && rest) return { kind: "project", route, message: (rest[1] ?? "").trim() };
  }
  return { kind: "fallback", message: body };
}

export function terminalScriptArgs(command: string): string[] {
  return ["-e", "on run argv", "-e", 'tell application "Terminal"', "-e", "activate",
    "-e", "do script (item 1 of argv)", "-e", "end tell", "-e", "end run", command];
}

export async function runOsascript(args: string[], bin = "/usr/bin/osascript", signal?: AbortSignal): Promise<boolean> {
  try {
    const child = Bun.spawn([bin, ...args], {
      env: buildChildEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL", ...(signal ? { signal } : {}),
    });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

// T3 titles a new thread after the first line of its message, capped at 80 characters.
export function titleFromMessage(message: string): string {
  const first = message.trim().split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? "";
  return first.length <= TITLE_MAX_CHARS ? first : `${first.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

// Resolves to "timeout" once the signal aborts, even if the work ignores the signal.
function beforeDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T | "timeout"> {
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve("timeout");
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function createVoiceDispatcher(options: {
  settings: () => Settings;
  secrets: () => Secrets;
  paBin: () => string | null;
  resolveCli: (cli: string) => string | null;
  socketPath: string;
  notify?: Notify;
  homeDir?: string;
  osascript?: (args: string[], signal: AbortSignal) => Promise<boolean>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  deadlineMs?: number;
  threadDeadlineMs?: number;
  threads?: { service: ThreadService; t3: T3Cli; available: () => boolean };
  projects?: () => readonly CatalogProject[];
}) {
  const { notify, homeDir, socketPath, now = Date.now, deadlineMs = DISPATCH_DEADLINE_MS, threadDeadlineMs = THREAD_DISPATCH_DEADLINE_MS } = options;
  const osascript = options.osascript ?? ((args: string[], signal: AbortSignal) => runOsascript(args, undefined, signal));
  const post = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const launches = new Map<string, VoiceLaunchConsumeResponse & { expiresAt: number }>();

  const sweep = () => {
    for (const [id, entry] of launches) if (entry.expiresAt <= now()) launches.delete(id);
  };
  const alert = (result: VoiceDispatchResponse) => {
    const level = result.status === "rejected" ? "error" : result.status === "unknown" ? "warning" : "info";
    notify?.({ type: "hud.alert", message: result.message, level });
    return result;
  };
  const reject = (message: string, route: ProjectRoute | undefined = undefined) =>
    alert({ route: route?.id ?? null, status: "rejected", message });
  const confine = (path: string) => resolveSafePath(path, path, getConfiguredRoots(options.settings().config), homeDir);

  async function launch(prompt: string, cwd: string, route: ProjectRoute | undefined, message: string, signal: AbortSignal) {
    if (!prompt) return reject("Nothing to dispatch", route);
    const { cli_path, model } = options.settings().config.providers.definitions.anthropic;
    const cli = options.resolveCli(cli_path);
    if (!cli) return reject("Claude CLI not found", route);
    let directory: string;
    try {
      directory = confine(cwd);
    } catch {
      return reject("Launch directory is outside the configured roots", route);
    }
    if (!isDirectory(directory)) return reject("Launch directory does not exist", route);
    const bin = options.paBin();
    if (!bin || !QUOTABLE_PATH.test(bin)) return reject("pa CLI not found", route);
    if (!QUOTABLE_PATH.test(socketPath)) return reject("pa.sock path cannot be passed to Terminal", route);
    sweep();
    const id = randomUUID();
    launches.set(id, { argv: [cli, "--model", model, "--", prompt], cwd: directory, expiresAt: now() + LAUNCH_TTL_MS });
    const result = alert({ route: route?.id ?? null, status: "launched", message });
    const command = `'${bin}' voice launch --socket '${socketPath}' ${id}`;
    const launched = await beforeDeadline(osascript(terminalScriptArgs(command), signal), signal).catch(() => false);
    if (launched === true) return result;
    launches.delete(id);
    return reject(launched === "timeout" ? "Timed out opening Terminal" : "Terminal launch failed", route);
  }

  async function webhook(url: string, payload: { target_thread_query?: string; route?: ProjectRoute; message: string }, success: string, signal: AbortSignal) {
    const { route, message } = payload;
    const secret = options.secrets().t3_webhook_secret;
    if (!secret) return reject("T3 webhook secret is missing", route);
    if (!message) return reject("Nothing to dispatch", route);
    const body = JSON.stringify({
      event: "voice_dispatch", replayKey: randomUUID(), timestamp: now(), target_thread_query: payload.target_thread_query,
      project_hint: route?.t3_project_hint, root_path: route?.root_path, message,
    });
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    try {
      const response = await beforeDeadline(post(url, {
        method: "POST", body, redirect: "error", signal,
        headers: { "content-type": "application/json", "x-pa-signature": signature },
      }), signal);
      if (response === "timeout") return reject("T3 webhook timed out", route);
      void response.body?.cancel().catch(() => {});
      if (!response.ok) return reject(`T3 webhook returned ${response.status}`, route);
    } catch {
      return reject("T3 webhook is unreachable", route);
    }
    return alert({ route: route?.id ?? null, status: "queued", message: success });
  }

  async function legacy(plan: Exclude<DispatchPlan, { kind: "computer_use" }>, signal: AbortSignal, prefix = ""): Promise<VoiceDispatchResponse> {
    const privat = options.settings().config.roots.privat;
    const url = options.secrets().t3_webhook_url;
    const label = (route: ProjectRoute) => route.name ?? route.id;
    if (plan.kind === "thread") {
      if (url) return webhook(url, { target_thread_query: plan.query, route: plan.route, message: plan.message }, `${prefix}Queued for T3 thread "${plan.query}"`, signal);
      if (!plan.route) return reject(`${prefix}No project matches thread "${plan.query}" and no T3 webhook is configured`);
      return launch(plan.message, plan.route.root_path, plan.route, `${prefix}Opening Terminal Claude in ${label(plan.route)}`, signal);
    }
    if (plan.kind === "project") {
      if (url) return webhook(url, { route: plan.route, message: plan.message }, `${prefix}Queued for T3 (${label(plan.route)})`, signal);
      return launch(plan.message, plan.route.root_path, plan.route, `${prefix}Opening Terminal Claude in ${label(plan.route)}`, signal);
    }
    if (url) return webhook(url, { message: plan.message }, `${prefix}Queued for T3 Code`, signal);
    return launch(plan.message, privat, undefined, `${prefix}Opening Terminal Claude in Privat`, signal);
  }

  async function viaThreads(plan: Exclude<DispatchPlan, { kind: "computer_use" }>, threads: NonNullable<typeof options.threads>, signal: AbortSignal) {
    const { service, t3 } = threads;
    const settings = options.settings();
    const roots = threadRoots(settings, homeDir, options.projects?.());
    const routeOf = (root: string) => roots.find((item) => item.root === root)?.routeId ?? null;
    const fallback = () => legacy(plan.kind === "continue" ? { kind: "fallback", message: plan.message } : plan, signal, "T3 Code not running — ");
    const failed = (error: unknown, root: string, thread?: { id: string; title: string; created: boolean }) => {
      if (error instanceof ThreadsError) return reject(error.message);
      if (!(error instanceof T3Error)) return reject("Thread dispatch failed");
      if (error.submitted) {
        const message = `${thread ? `"${thread.title}" ` : "New thread "}${UNKNOWN_DELIVERY_NOTICE}`;
        return alert({ route: routeOf(root), status: "unknown", message, ...(thread ? { thread: { ...thread, root } } : {}) });
      }
      if (error.kind === "not_running" || error.kind === "unavailable") return fallback();
      return reject(error.kind === "timeout" ? "T3 did not answer in time" : error.message);
    };

    async function send(target: { threadId: string; projectId: string; root: string; title: string }, message: string) {
      if (!message) return reject("Nothing to dispatch");
      const thread = { id: target.threadId, title: target.title, created: false };
      try {
        if (service.requireBound(target.projectId) !== target.root) throw new ThreadsError(409, "Thread project binding changed");
        await t3.send(target.threadId, message, signal, threadDeadlineMs);
        service.rememberTarget(target);
        return alert({ route: routeOf(target.root), status: "queued", message: `Sent to ${target.title}`, thread: { ...thread, root: target.root } });
      } catch (error) {
        if (error instanceof T3Error && error.submitted) service.rememberTarget(target);
        return failed(error, target.root, thread);
      }
    }

    async function startIn(root: string, message: string) {
      if (!message) return reject("Nothing to dispatch");
      const title = titleFromMessage(message);
      let projectId: string;
      try {
        projectId = await service.ensureBound(root, signal);
      } catch (error) {
        return failed(error, root);
      }
      try {
        const ack = await t3.start(projectId, message, signal, threadDeadlineMs);
        service.rememberTarget({ threadId: ack.threadId, projectId, root, title });
        void service.refresh();
        return alert({ route: routeOf(root), status: "queued", message: `Started thread "${title}"`, thread: { id: ack.threadId, title, root, created: true } });
      } catch (error) {
        return failed(error, root);
      }
    }

    if (plan.kind === "thread") {
      const match = service.titleMatch(plan.query);
      if (match.kind === "none") return reject(`No thread matches "${plan.query}"`);
      if (match.kind === "ambiguous") return reject(`Several threads match "${plan.query}": ${match.candidates.join(", ")}`);
      const { row, root } = match.thread;
      return send({ threadId: row.threadId, projectId: row.projectId, root, title: row.title }, plan.message);
    }
    if (plan.kind === "continue") {
      const target = service.currentTarget();
      return target ? send(target, plan.message) : reject("No current voice thread; say \"thread <name>, …\" first");
    }
    if (plan.kind === "project") {
      const root = roots.find((item) => item.routeId === plan.route.id)?.root;
      return root ? startIn(root, plan.message) : reject("Project root is not available for threads");
    }
    const pinned = service.pinnedTarget();
    if (pinned) return send(pinned, plan.message);
    const privat = roots.find((item) => item.routeId === null)?.root;
    return privat ? startIn(privat, plan.message) : reject("Privat root is not available for threads");
  }

  async function dispatch(text: string): Promise<VoiceDispatchResponse> {
    const settings = options.settings();
    const plan = planDispatch(text, settings, options.projects?.().map(({ route }) => route));
    if (plan.kind === "computer_use") return launch(plan.prompt, settings.config.roots.privat, undefined, "Opening Terminal for computer use", AbortSignal.timeout(deadlineMs));
    if (t3WritesBlocked()) return reject(SANDBOX_T3_MESSAGE);
    const threads = options.threads;
    if (!threads?.available()) return legacy(plan.kind === "continue" ? { kind: "fallback", message: plan.message } : plan, AbortSignal.timeout(deadlineMs));
    const signal = AbortSignal.timeout(threadDeadlineMs);
    if (threads.service.isRunning() === false) return legacy(plan.kind === "continue" ? { kind: "fallback", message: plan.message } : plan, signal, "T3 Code not running — ");
    return viaThreads(plan, threads, signal);
  }

  function consume(id: string): VoiceLaunchConsumeResponse | "unknown" | "unconfined" {
    sweep();
    const entry = launches.get(id);
    launches.delete(id);
    if (!entry) return "unknown";
    try {
      if (confine(entry.cwd) !== entry.cwd) return "unconfined";
    } catch {
      return "unconfined";
    }
    return { argv: entry.argv, cwd: entry.cwd };
  }

  return { dispatch, consume };
}

export type VoiceDispatcher = ReturnType<typeof createVoiceDispatcher>;
