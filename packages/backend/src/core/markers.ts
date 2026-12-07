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

const sha256 = (value: string) => Bun.CryptoHasher.hash("sha256", value, "hex");

// Removes a trailing PA marker and any file-level BOM while keeping text, hard-break suffix, and line ending intact.
export function stripPaMarkerFromLine(line: string): string {
  const withoutBom = line.startsWith("\uFEFF") ? line.slice(1) : line;
  const ending = /\r?\n$/.exec(withoutBom)?.[0] ?? "";
  const body = ending ? withoutBom.slice(0, -ending.length) : withoutBom;
  const parsed = parseTrailingMarker(body);
  return `${parsed.bodyBeforeMarker}${parsed.trailingSpaces}${ending}`;
}

export const todoOwnershipHash = (line: string): string => sha256(stripPaMarkerFromLine(line));

// Encodes item ID with marker-independent, BOM-independent content hash when an ID exists.
export function todoOwnershipToken(line: string): string {
  const withoutBom = line.startsWith("\uFEFF") ? line.slice(1) : line;
  const ending = /\r?\n$/.exec(withoutBom)?.[0] ?? "";
  const body = ending ? withoutBom.slice(0, -ending.length) : withoutBom;
  const parsed = parseTrailingMarker(body);
  const hash = todoOwnershipHash(line);
  return parsed.marker?.id ? `id:${parsed.marker.id}:${hash}` : hash;
}

// Accepts id-scoped tokens (BOM-invariant), marker-stripped hashes, stored legacy whole-line hashes, and legacy hashes after adoption.
export function matchesTodoOwnershipHash(line: string, noteId: number, storedHashes: readonly string[]): boolean {
  if (storedHashes.length === 0) return false;
  const withoutBom = line.startsWith("\uFEFF") ? line.slice(1) : line;
  const ending = /\r?\n$/.exec(withoutBom)?.[0] ?? "";
  const body = ending ? withoutBom.slice(0, -ending.length) : withoutBom;
  const parsed = parseTrailingMarker(body);
  const contentHash = todoOwnershipHash(line);
  if (parsed.marker?.id) {
    if (storedHashes.includes(`id:${parsed.marker.id}:${contentHash}`)) return true;
    // Compatibility with tokens stored before BOM-stripping when a row moves on/off line 0.
    const withBomHash = sha256(`\uFEFF${parsed.bodyBeforeMarker}${parsed.trailingSpaces}${ending}`);
    if (storedHashes.includes(`id:${parsed.marker.id}:${withBomHash}`)) return true;
  }
  const legacyOnly = storedHashes.filter((entry) => !entry.startsWith("id:"));
  if (legacyOnly.length === 0) return false;
  if (
    legacyOnly.includes(contentHash) ||
    legacyOnly.includes(sha256(line)) ||
    legacyOnly.includes(sha256(withoutBom)) ||
    legacyOnly.includes(sha256(`\uFEFF${withoutBom}`))
  ) {
    return true;
  }
  if (parsed.marker && !parsed.marker.legacy && parsed.marker.noteId === noteId) {
    const withSameSpacing = `${parsed.bodyBeforeMarker}${parsed.leadingSpaces}<!-- pa:n${noteId} -->${parsed.trailingSpaces}${ending}`;
    if (legacyOnly.includes(sha256(withSameSpacing)) || legacyOnly.includes(sha256(`\uFEFF${withSameSpacing}`))) return true;
    const canonicalLegacy = `${parsed.bodyBeforeMarker.replace(/[ \t]+$/, "")} <!-- pa:n${noteId} -->${parsed.trailingSpaces}${ending}`;
    if (canonicalLegacy !== withSameSpacing && (legacyOnly.includes(sha256(canonicalLegacy)) || legacyOnly.includes(sha256(`\uFEFF${canonicalLegacy}`)))) return true;
  }
  return false;
}
