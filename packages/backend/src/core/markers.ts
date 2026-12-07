import { randomBytes } from "node:crypto";

export type PaMarker = {
  id: string | null;
  noteId: number | null;
  legacy: boolean;
  raw: string;
};

export type ParsedTrailingMarker = {
  text: string;
  bodyBeforeMarker: string;
  marker: PaMarker | null;
  leadingSpaces: string;
  trailingSpaces: string;
  markerSuffix: string;
};

const TRAILING_MARKER = /([ \t]+)(<!-- pa id=([A-Za-z0-9_-]{4,32})(?: n=(\d{1,15}))? -->|<!-- pa:n(\d{1,15}) -->)([ \t]*|[ \t]*\\)$/;
const STANDALONE_MARKER = /^[ \t]*(?:<!-- pa id=[A-Za-z0-9_-]{4,32}(?: n=\d{1,15})? -->|<!-- pa:n\d{1,15} -->)[ \t]*$/;

export const isPaMarkerComment = (value: string): boolean => STANDALONE_MARKER.test(value);

export function formatPaMarker(id: string, noteId?: number | null): string {
  return noteId !== null && noteId !== undefined ? `<!-- pa id=${id} n=${noteId} -->` : `<!-- pa id=${id} -->`;
}

export function generateItemId(used?: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 64; attempt++) {
    const id = randomBytes(4).toString("hex");
    if (!used?.has(id)) return id;
  }
  return randomBytes(8).toString("hex");
}

// Splits a line body (without line ending) into its text before any trailing PA marker and the parsed marker.
export function parseTrailingMarker(body: string): ParsedTrailingMarker {
  const match = TRAILING_MARKER.exec(body);
  if (!match || match.index === undefined) {
    return { text: body.trim(), bodyBeforeMarker: body, marker: null, leadingSpaces: "", trailingSpaces: "", markerSuffix: "" };
  }
  const leadingSpaces = match[1] ?? "";
  const raw = match[2] ?? "";
  const id = match[3] ?? null;
  const noteId = match[4] !== undefined ? Number(match[4]) : match[5] !== undefined ? Number(match[5]) : null;
  const legacy = match[5] !== undefined;
  const trailingSpaces = match[6] ?? "";
  const bodyBeforeMarker = body.slice(0, match.index);
  const text = `${bodyBeforeMarker}${trailingSpaces.endsWith("\\") ? trailingSpaces : ""}`.trim();
  return {
    text,
    bodyBeforeMarker,
    marker: { id, noteId, legacy, raw },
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
