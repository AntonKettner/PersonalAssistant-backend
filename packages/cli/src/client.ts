import { ApiErrorSchema } from "@pa/shared";
import { resolveRuntimeDirs } from "@pa/shared/paths";
import { z } from "zod";

export class CliError extends Error {
  constructor(message: string, readonly code = "unavailable") { super(message); }
}

// Sends one JSON request over pa.sock and parses the reply with the shared response schema.
export async function request<T>(schema: z.ZodType<T>, method: string, path: string, body?: unknown, timeoutMs?: number,
  socket = resolveRuntimeDirs().socketPath): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`http://localhost${path}`, {
      method, unix: socket, redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  } catch {
    throw new CliError(`pa-backend is not reachable at ${socket}`);
  }
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const api = ApiErrorSchema.safeParse(data).data?.error;
    const simple = z.object({ error: z.string(), reason: z.string().optional() }).safeParse(data).data;
    const reason = api?.message ?? simple?.reason ?? simple?.error;
    throw new CliError(reason ?? `Request failed with status ${response.status}`, simple?.error ?? api?.code ?? "request_failed");
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new CliError("Unexpected response from pa-backend", "invalid_response");
  return parsed.data;
}
