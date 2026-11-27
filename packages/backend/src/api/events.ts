import { type SseEvent } from "@pa/shared";

export function createEventHub() {
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const send = (client: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) => {
    try {
      client.enqueue(chunk);
    } catch {
      clients.delete(client);
    }
  };

  return {
    notify(event: SseEvent) {
      const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
      for (const client of clients) send(client, chunk);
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
