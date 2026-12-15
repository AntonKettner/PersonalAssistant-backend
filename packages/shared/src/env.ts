// Environment variable allowlist for spawned LLM CLI provider subprocesses.
export const PROVIDER_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PA_STATE_DIR",
  "XDG_STATE_HOME",
] as const;

export interface BuildProviderEnvOptions {
  baseEnv?: Record<string, string | undefined>;
  suppressTalkback: boolean;
}

// Builds a sanitized child environment without forwarding inherited API secrets or tokens.
export function buildProviderEnv(options: BuildProviderEnvOptions): Record<string, string> {
  const source = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const key of PROVIDER_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  if (options.suppressTalkback) {
    env.PA_TALKBACK_SUPPRESS = "1";
  }
  return env;
}

// Environment Electron passes to pa-backend: the provider allowlist plus named production PA variables.
export const PA_PROCESS_ENV_ALLOWLIST = [...PROVIDER_ENV_ALLOWLIST, "PA_CONFIG_DIR", "PA_SUPERVISED", "PA_MACOS_HELPER", "PA_SANDBOX_ROOT"] as const;

// Allowlisted environment for every non-provider child process PA spawns (t3, codex app-server, shells, osascript).
export function buildChildEnv(baseEnv: Record<string, string | undefined> = process.env): Record<string, string> {
  return buildProviderEnv({ baseEnv, suppressTalkback: false });
}
