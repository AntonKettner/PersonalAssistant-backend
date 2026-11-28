import { createHmac, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { type ProjectRoute, type Secrets, type VoiceDispatchResponse, type VoiceLaunchConsumeResponse } from "@pa/shared";
import { getConfiguredRoots } from "@pa/shared/paths";
import { resolveSafePath } from "../core/safety";
import { type Settings } from "../core/settings";
import { type Notify } from "../core/state";

export const LAUNCH_TTL_MS = 300_000;
export const DISPATCH_DEADLINE_MS = 4000;
const QUOTABLE_PATH = /^\/[^'\x00-\x1f\x7f]*$/;

export type DispatchPlan =
  | { kind: "computer_use"; prompt: string }
  | { kind: "thread"; query: string; message: string; route: ProjectRoute | undefined }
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
export function planDispatch(text: string, settings: Settings): DispatchPlan {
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
    return { kind: "thread", query: thread[1], message: (thread[2] ?? "").trim(), route: threadRoute(thread[1], settings.routes.routes) };
  }
  const aliases = settings.routes.routes.flatMap((route) => aliasesOf(route).map((alias) => ({ alias, route })))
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
      stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL", ...(signal ? { signal } : {}),
    });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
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
}) {
  const { notify, homeDir, socketPath, now = Date.now, deadlineMs = DISPATCH_DEADLINE_MS } = options;
  const osascript = options.osascript ?? ((args: string[], signal: AbortSignal) => runOsascript(args, undefined, signal));
  const post = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const launches = new Map<string, VoiceLaunchConsumeResponse & { expiresAt: number }>();

  const sweep = () => {
    for (const [id, entry] of launches) if (entry.expiresAt <= now()) launches.delete(id);
  };
  const alert = (result: VoiceDispatchResponse) => {
    notify?.({ type: "hud.alert", message: result.message, level: result.status === "rejected" ? "error" : "info" });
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

  async function dispatch(text: string): Promise<VoiceDispatchResponse> {
    const settings = options.settings();
    const plan = planDispatch(text, settings);
    const signal = AbortSignal.timeout(deadlineMs);
    const privat = settings.config.roots.privat;
    if (plan.kind === "computer_use") return launch(plan.prompt, privat, undefined, "Opening Terminal for computer use", signal);
    const url = options.secrets().t3_webhook_url;
    if (plan.kind === "thread") {
      if (url) return webhook(url, { target_thread_query: plan.query, route: plan.route, message: plan.message }, `Queued for T3 thread "${plan.query}"`, signal);
      if (!plan.route) return reject(`No project matches thread "${plan.query}" and no T3 webhook is configured`);
      return launch(plan.message, plan.route.root_path, plan.route, `Opening Terminal Claude in ${plan.route.name ?? plan.route.id}`, signal);
    }
    if (plan.kind === "project") {
      if (url) return webhook(url, { route: plan.route, message: plan.message }, `Queued for T3 (${plan.route.name ?? plan.route.id})`, signal);
      return launch(plan.message, plan.route.root_path, plan.route, `Opening Terminal Claude in ${plan.route.name ?? plan.route.id}`, signal);
    }
    if (url) return webhook(url, { message: plan.message }, "Queued for T3 Code", signal);
    return launch(plan.message, privat, undefined, "Opening Terminal Claude in Privat", signal);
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
