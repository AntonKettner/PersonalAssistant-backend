import { describe, expect, test } from "bun:test";
import { suggestCategories } from "../src/core/categorize";
import { markerCategory, parseTrailingMarker, spliceMarkerTokens, withMarkerTokens } from "../src/core/markers";
import { applyItemsToTodoFile, applyItemsToWishFile } from "../src/core/writer";
import { type Complete } from "../src/core/providers";
import { todoItemRevision } from "../src/todos/todos";

describe("item categories", () => {
  test("marker tokens: an unknown cat= value reads as none, and each token changes alone", () => {
    expect(markerCategory(parseTrailingMarker("- x <!-- pa id=aaaa1111 cat=infra -->").marker)).toBe("infra");
    expect(markerCategory(parseTrailingMarker("- x <!-- pa id=aaaa1111 cat=sales -->").marker)).toBeNull();
    expect(withMarkerTokens(["x=1", "cat=app"], { snoozedUntil: "2026-12-20T09:00:00.000Z" })).toEqual(["x=1", "cat=app", "snooze=2026-12-20T09:00:00Z"]);
    expect(spliceMarkerTokens("<!-- pa id=aaaa1111 cat=app x=1 -->", { category: "people" })).toBe("<!-- pa id=aaaa1111 x=1 cat=people -->");
  });

  test("new extracted items carry their category in the marker", () => {
    const todo = applyItemsToTodoFile("", [{ id: "aaaa1111", kind: "todo.add", file: ".todos/README.md", text: "Renew the TLS certificate", category: "infra" }]);
    expect(todo.content).toContain("<!-- pa id=aaaa1111 cat=infra -->");
    const wish = applyItemsToWishFile("", [{ id: "bbbb2222", kind: "wish.add", file: ".chat-wishes/wishes.md", text: "Export to CSV", category: "app" }]);
    expect(wish.content).toContain("<!-- pa id=bbbb2222 cat=app -->");
    const plain = applyItemsToWishFile("", [{ id: "cccc3333", kind: "wish.add", file: ".chat-wishes/wishes.md", text: "Export to PDF", category: null }]);
    expect(plain.content).toContain("<!-- pa id=cccc3333 -->");
  });

  test("a category change gives the to-do a new item revision, and none keeps the old one", () => {
    const base = todoItemRevision("p", "aaaa1111", "open", "Call Ana");
    expect(todoItemRevision("p", "aaaa1111", "open", "Call Ana", null, [], "full", null, null)).toBe(base);
    expect(todoItemRevision("p", "aaaa1111", "open", "Call Ana", null, [], "full", null, "infra")).not.toBe(base);
  });

  test("suggestions keep only keys that were asked for", async () => {
    const complete = (async () => ({ data: { items: [{ key: "t:1", category: "research" }, { key: "x:9", category: "app" }] } })) as unknown as Complete;
    const found = await suggestCategories(complete, [{ key: "t:1", text: "Compare the hosting offers" }]);
    expect([...found]).toEqual([["t:1", "research"]]);
  });
});
