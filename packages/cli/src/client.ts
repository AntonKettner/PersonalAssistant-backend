import { ApiErrorSchema } from "@pa/shared";
import { resolveRuntimeDirs } from "@pa/shared/paths";
import { z } from "zod";

export class CliError extends Error {}

// Sends one JSON request over pa.sock and parses the reply with the shared response schema.
export async function request<T>(schema: z.ZodType<T>, method: string, path: string, body?: unknown, timeoutMs?: number,
  socket = resolveRuntimeDirs().socketPath): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`http://localhost${path}`, {
      method, unix: socket,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  } catch {
    throw new CliError(`pa-backend is not reachable at ${socket}`);
  }
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const reason = ApiErrorSchema.safeParse(data).data?.error.message ?? z.object({ error: z.string() }).safeParse(data).data?.error;
    throw new CliError(reason ?? `Request failed with status ${response.status}`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new CliError("Unexpected response from pa-backend");
  return parsed.data;
}
