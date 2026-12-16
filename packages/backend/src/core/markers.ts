import { randomBytes } from "node:crypto";
import { ITEM_CATEGORIES, type ItemCategory, type WishCoverage } from "@pa/shared";

export type PaMarker = {
  id: string | null;
  noteId: number | null;
  wishIds: string[];
  wishCoverage: WishCoverage;
  extraTokens: readonly string[];
  legacy: boolean;
  raw: string;
};

export type FormatPaMarkerOptions = {
  noteId?: number | null;
  wishIds?: readonly string[];
  wishCoverage?: WishCoverage;
  extraTokens?: readonly string[];
};

export type ParsedTrailingMarker = {
  text: string;
  bodyBeforeMarker: string;
  marker: PaMarker | null;
  leadingSpaces: string;
  trailingSpaces: string;
  markerSuffix: string;
};

const TRAILING_COMMENT = /([ \t]+)(<!-- pa(?::n(\d{1,16})| ([^<>]+?)) -->)([ \t]*|[ \t]*\\)$/;
const ID_VALUE = /^[A-Za-z0-9_-]{4,32}$/;
const NOTE_VALUE = /^\d{1,16}$/;
const WISH_ID_VALUE = /^[A-Za-z0-9_-]{1,32}$/;
const EXTRA_TOKEN = /^[A-Za-z][A-Za-z0-9_-]*=[^\s<>]+$/;

export function sanitizeWishIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (!WISH_ID_VALUE.test(raw) || raw.includes("--") || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function sanitizeExtraTokens(tokens: readonly string[] | undefined): string[] {
  if (!tokens || tokens.length === 0) return [];
  const out: string[] = [];
  for (const token of tokens) {
    if (!EXTRA_TOKEN.test(token) || token.includes("--")) continue;
    const key = token.slice(0, token.indexOf("="));
    if (key === "id" || key === "n" || key === "w" || key === "cov") continue;
    out.push(token);
  }
  return out;
}

export const isPaMarkerComment = (value: string): boolean =>
  parseTrailingMarker(` ${value}`).marker?.raw === value.replace(/^[ \t]+|[ \t]+$/g, "");

export function formatPaMarker(id: string, noteIdOrOptions?: number | null | FormatPaMarkerOptions): string {
  const opts: FormatPaMarkerOptions =
    typeof noteIdOrOptions === "number" || noteIdOrOptions === null || noteIdOrOptions === undefined
      ? { noteId: noteIdOrOptions }
      : noteIdOrOptions;
  const parts = [`id=${id}`];
  if (opts.noteId !== null && opts.noteId !== undefined) {
    parts.push(`n=${opts.noteId}`);
  }
  const wishIds = sanitizeWishIds(opts.wishIds);
  if (wishIds.length > 0) {
    parts.push(`w=${wishIds.join(",")}`);
    if (opts.wishCoverage === "partial") {
      parts.push("cov=partial");
    }
  }
  for (const extra of sanitizeExtraTokens(opts.extraTokens)) {
    parts.push(extra);
  }
  return `<!-- pa ${parts.join(" ")} -->`;
}

export function generateItemId(used?: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 64; attempt++) {
    const id = randomBytes(4).toString("hex");
    if (!used?.has(id)) return id;
  }
  return randomBytes(8).toString("hex");
}

function parseCanonicalTokens(tokenText: string): Omit<PaMarker, "legacy" | "raw"> | null {
  if (tokenText.includes("--") || /^\s|\s$/.test(tokenText) || /\s{2,}|\t/.test(tokenText)) return null;
  const tokens = tokenText.split(" ");
  let id: string | null = null;
  let noteId: number | null = null;
  let wishIds: string[] = [];
  let wishCoverage: WishCoverage = "full";
  let sawWish = false;
  let sawCov = false;
  const extraTokens: string[] = [];

  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq <= 0 || eq === token.length - 1) return null;
    const key = token.slice(0, eq);
    const val = token.slice(eq + 1);
    if (key === "id") {
      if (id !== null || !ID_VALUE.test(val)) return null;
      id = val;
    } else if (key === "n") {
      if (noteId !== null || !NOTE_VALUE.test(val)) return null;
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed)) return null;
      noteId = parsed;
    } else if (key === "w") {
      if (sawWish) return null;
      sawWish = true;
      const rawIds = val.split(",");
      if (rawIds.some((item) => !WISH_ID_VALUE.test(item))) return null;
      wishIds = sanitizeWishIds(rawIds);
    } else if (key === "cov") {
      if (sawCov || (val !== "partial" && val !== "full")) return null;
      sawCov = true;
      wishCoverage = val;
    } else {
      if (!EXTRA_TOKEN.test(token)) return null;
      extraTokens.push(token);
    }
  }
  if (id === null) return null;
  return { id, noteId, wishIds, wishCoverage: wishIds.length > 0 ? wishCoverage : "full", extraTokens };
}

// Splits a line body (without line ending) into its text before any trailing PA marker and the parsed marker.
export function parseTrailingMarker(body: string): ParsedTrailingMarker {
  const none: ParsedTrailingMarker = {
    text: body.trim(),
    bodyBeforeMarker: body,
    marker: null,
    leadingSpaces: "",
    trailingSpaces: "",
    markerSuffix: "",
  };
  const match = TRAILING_COMMENT.exec(body);
  if (!match) return none;
  const leadingSpaces = match[1] ?? "";
  const raw = match[2] ?? "";
  const legacyNote = match[3];
  const canonicalTokens = match[4];
  const trailingSpaces = match[5] ?? "";

  let marker: PaMarker | null = null;
  if (legacyNote !== undefined) {
    const noteId = Number(legacyNote);
    if (!Number.isSafeInteger(noteId)) return none;
    marker = { id: null, noteId, wishIds: [], wishCoverage: "full", extraTokens: [], legacy: true, raw };
  } else if (canonicalTokens !== undefined) {
    const parsed = parseCanonicalTokens(canonicalTokens);
    if (!parsed) return none;
    marker = { ...parsed, legacy: false, raw };
  }
  if (!marker) return none;

  const bodyBeforeMarker = body.slice(0, match.index);
  const text = `${bodyBeforeMarker}${trailingSpaces.endsWith("\\") ? trailingSpaces : ""}`.trim();
  return {
    text,
    bodyBeforeMarker,
    marker,
    leadingSpaces,
    trailingSpaces,
    markerSuffix: body.slice(match.index),
  };
}

// Removes a trailing PA marker and any file-level BOM while keeping text, hard-break suffix, and line ending intact.
export function stripPaMarkerFromLine(line: string): string {
  const withoutBom = line.startsWith("\uFEFF") ? line.slice(1) : line;
  const ending = /\r?\n$/.exec(withoutBom)?.[0] ?? "";
  const body = ending ? withoutBom.slice(0, -ending.length) : withoutBom;
  const parsed = parseTrailingMarker(body);
  return `${parsed.bodyBeforeMarker}${parsed.trailingSpaces}${ending}`;
}

const SNOOZE_TOKEN = "snooze=";
const CATEGORY_TOKEN = "cat=";

const tokenValue = (marker: PaMarker | null | undefined, prefix: string) =>
  marker?.extraTokens.find((token) => token.startsWith(prefix))?.slice(prefix.length);

// The ISO time in a marker's `snooze=` token until which the item stays set aside, or null.
export function markerSnooze(marker: PaMarker | null | undefined): string | null {
  const value = tokenValue(marker, SNOOZE_TOKEN);
  return value && !Number.isNaN(Date.parse(value)) ? value : null;
}

// The category in a marker's `cat=` token, or null when it has none or an unknown one.
export function markerCategory(marker: PaMarker | null | undefined): ItemCategory | null {
  const value = tokenValue(marker, CATEGORY_TOKEN);
  return ITEM_CATEGORIES.find((category) => category === value) ?? null;
}

// An explicit off overrides a legacy waiting heading.
export function markerWaiting(marker: PaMarker | null | undefined): boolean | undefined {
  const value = tokenValue(marker, "waiting=");
  return value === "1" || value === "auto" ? true : value === "0" ? false : undefined;
}

// Only explicit user decisions protect a row when its source meeting is regenerated.
export function manualFields(marker: PaMarker | null | undefined): boolean {
  const waiting = tokenValue(marker, "waiting=");
  return waiting === "1" || waiting === "0" || tokenValue(marker, "catEdit=") === "1";
}

// The marker-token values an edit sets: undefined keeps a token, null removes it.
export type MarkerTokenEdit = { waitingOnUser?: boolean; snoozedUntil?: string | null; category?: ItemCategory | null };

const tokenChanges = (edit: MarkerTokenEdit): [string, string | null][] => [
  ...(edit.snoozedUntil !== undefined ? [[SNOOZE_TOKEN, snoozeTokenValue(edit.snoozedUntil)] as [string, string | null]] : []),
  ...(edit.waitingOnUser !== undefined ? [["waiting=", edit.waitingOnUser ? "1" : "0"] as [string, string]] : []),
  ...(edit.category !== undefined ? [[CATEGORY_TOKEN, edit.category] as [string, string | null]] : []),
];

// Extra tokens with each token the edit names replaced, or removed when its value is null.
export function withMarkerTokens(tokens: readonly string[], edit: MarkerTokenEdit, meeting = false): string[] {
  let next = [...tokens];
  for (const [prefix, value] of tokenChanges(edit)) {
    next = next.filter((token) => !token.startsWith(prefix));
    if (value) next.push(`${prefix}${value}`);
  }
  if (meeting && edit.category !== undefined && !next.includes("catEdit=1")) next.push("catEdit=1");
  return next;
}

// Second precision keeps the marker token short; callers have already checked it is an ISO time.
export const snoozeTokenValue = (until: string | null): string | null =>
  until === null ? null : new Date(until).toISOString().replace(/\.\d{3}Z$/, "Z");

// Replaces only the tokens the edit names, so every other byte of the marker stays as written.
export function spliceMarkerTokens(raw: string, edit: MarkerTokenEdit): string {
  const tokens = withMarkerTokens(raw.slice("<!-- pa ".length, -" -->".length).split(" "), edit, / n=\d+ /.test(raw));
  return `<!-- pa ${tokens.join(" ")} -->`;
}

// Whether a snooze time is still ahead of `now`.
export const isSnoozed = (until: string | null | undefined, now: Date): boolean =>
  Boolean(until) && Date.parse(until!) > now.getTime();
