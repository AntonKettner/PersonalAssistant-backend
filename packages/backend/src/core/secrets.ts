import { type Secrets, SecretsSchema, type SecretsStatus, StdinSecretsFrameSchema } from "@pa/shared";

const MAX_FRAME_BYTES = 64 * 1024;

function testModeSecrets(env: Record<string, string | undefined>): Secrets {
  if (env.PA_TEST_MODE !== "1") return {};
  const candidate = Object.fromEntries(Object.entries({
    soniox_api_key: env.PA_TEST_SONIOX_API_KEY,
    elevenlabs_api_key: env.PA_TEST_ELEVENLABS_API_KEY,
    t3_webhook_url: env.PA_TEST_T3_WEBHOOK_URL,
    t3_webhook_secret: env.PA_TEST_T3_WEBHOOK_SECRET,
  }).filter(([, value]) => value));
  return SecretsSchema.safeParse(candidate).data ?? {};
}

export function createSecretsStore(env: Record<string, string | undefined> = process.env) {
  let secrets = testModeSecrets(env);
  let vaultAvailable = false;

  function applyFrame(line: string): boolean {
    try {
      const frame = StdinSecretsFrameSchema.safeParse(JSON.parse(line));
      if (!frame.success) return false;
      secrets = frame.data.secrets;
      vaultAvailable = frame.data.vault_available;
      return true;
    } catch {
      return false;
    }
  }

  return {
    get: () => secrets,
    status: (): SecretsStatus => ({
      soniox: secrets.soniox_api_key !== undefined,
      elevenlabs: secrets.elevenlabs_api_key !== undefined,
      t3_webhook: secrets.t3_webhook_url !== undefined && secrets.t3_webhook_secret !== undefined,
      vault_available: vaultAvailable,
    }),
    applyFrame,
    // Applies newline-delimited stdin frames until EOF; invalid or oversized frames are dropped.
    async readFrames(stream: ReadableStream<Uint8Array>, onInvalid: () => void = () => {}) {
      const decoder = new TextDecoder();
      let buffer = "";
      const reader = stream.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        if (buffer.length > MAX_FRAME_BYTES) buffer = "";
        for (const line of lines) {
          if (line.trim() && !applyFrame(line)) onInvalid();
        }
      }
      if (buffer.trim() && !applyFrame(buffer)) onInvalid();
    },
  };
}

export type SecretsStore = ReturnType<typeof createSecretsStore>;
