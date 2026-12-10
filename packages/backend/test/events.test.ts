import { expect, test } from "bun:test";
import { createEventHub } from "../src/api/events";

test("workChanged sends one notice per settled burst with every scope it touched", async () => {
  const hub = createEventHub(20);
  const controller = new AbortController();
  const reader = hub.stream(controller.signal).getReader();
  await reader.read();
  hub.workChanged(["todos"]);
  hub.workChanged(["wishes", "todos"]);
  hub.workChanged(["activity"]);
  const { value } = await reader.read();
  const text = new TextDecoder().decode(value);
  expect(JSON.parse(text.slice("data: ".length))).toEqual({ type: "work.changed", scopes: ["todos", "wishes", "activity"] });
  hub.close();
  controller.abort();
});
