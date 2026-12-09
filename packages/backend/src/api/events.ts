import { type SseEvent, type WorkChangeScope } from "@pa/shared";

// Writes land in bursts (store, file, apply); one trailing notice per burst arrives after the burst settles.
const WORK_CHANGED_SETTLE_MS = 100;

export function createEventHub(settleMs = WORK_CHANGED_SETTLE_MS) {
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let pendingScopes = new Set<WorkChangeScope>();
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const encoder = new TextEncoder();
  const send = (client: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) => {
    try {
      client.enqueue(chunk);
    } catch {
      clients.delete(client);
    }
  };

  const notify = (event: SseEvent) => {
    const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    for (const client of clients) send(client, chunk);
  };

  return {
    notify,
    // Tells the app which lists changed, once the burst of writes behind it has settled and reads see it.
    workChanged(scopes: readonly WorkChangeScope[]) {
      for (const scope of scopes) pendingScopes.add(scope);
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        const settled = [...pendingScopes];
        pendingScopes = new Set();
        if (settled.length > 0) notify({ type: "work.changed", scopes: settled });
      }, settleMs);
    },
    stream(signal: AbortSignal): ReadableStream<Uint8Array> {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const remove = () => {
        if (controller) clients.delete(controller);
      };
      signal.addEventListener("abort", remove, { once: true });
      return new ReadableStream<Uint8Array>({
        start(client) {
          controller = client;
          clients.add(client);
          send(client, encoder.encode(": connected\n\n"));
        },
        cancel: remove,
      });
    },
    close() {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      for (const client of clients) {
        try {
          client.close();
        } catch {
          continue;
        }
      }
      clients.clear();
    },
  };
}

export type EventHub = ReturnType<typeof createEventHub>;
