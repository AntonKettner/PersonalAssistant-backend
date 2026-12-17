import { expect, test } from "bun:test";
import { TodoEditSchema, WishEditSchema } from "@pa/shared";
import { formatPaMarker, manualFields, markerWaitOn, parseTrailingMarker, waitOnTokenValue, withMarkerTokens } from "../src/core/markers";

const roundTrip = (name: string) =>
  markerWaitOn(parseTrailingMarker(`- x ${formatPaMarker("abcd1234", { extraTokens: [`waitOn=${waitOnTokenValue(name)}`] })}`).marker);

test("a waitOn name survives the marker whatever it contains", () => {
  for (const name of ["NMC", "finance team", "Ana--Lena", "?", "a<b>c", "Zoë & co"]) expect(roundTrip(name)).toBe(name);
  expect(roundTrip("  ")).toBe("");
  expect(roundTrip(` ${"x".repeat(100)} `)).toBe("x".repeat(80));
});

test("only a user's waitOn change protects a meeting row", () => {
  const marker = (tokens: string[]) => parseTrailingMarker(`- x ${formatPaMarker("abcd1234", { noteId: 7, extraTokens: tokens })}`).marker;
  expect(manualFields(marker(["waitOn=NMC"]))).toBe(false);
  expect(manualFields(marker(withMarkerTokens(["waitOn=NMC"], { waitingOn: null }, true)))).toBe(true);
  expect(withMarkerTokens(["waitOn=NMC"], { waitingOn: "NMC" }, true)).toEqual(["waitOn=NMC"]);
});

test("an edit may not wait for the user and on someone else at once", () => {
  const todo = { type: "set", line: 1, current: "x", waitingOnUser: true, waitingOn: "NMC" };
  expect(TodoEditSchema.safeParse(todo).success).toBe(false);
  expect(TodoEditSchema.safeParse({ ...todo, waitingOn: null }).success).toBe(true);
  expect(WishEditSchema.safeParse({ type: "set", line: 1, textMd: "x", waitingOnUser: true, waitingOn: "" }).success).toBe(false);
  expect(TodoEditSchema.safeParse({ type: "set", line: 1, current: "x", waitingOn: "x".repeat(81) }).success).toBe(false);
});
