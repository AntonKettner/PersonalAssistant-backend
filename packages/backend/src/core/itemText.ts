// Content rules for wish and to-do text: one plain owner-facing sentence, at most 3 short sub-points, no engineering trail.

export const MAX_SUB_POINTS = 3;

export type ItemTextIssue = "commit" | "branch" | "score" | "model" | "path" | "test_count" | "bookkeeping" | "review_line";

const MODEL = String.raw`(?:Opus|Sol|Gemini|Fable|Codex|Sonnet|Haiku|GPT)`;
const NUM = String.raw`\d+(?:\.\d+)?`;

const PATTERNS: readonly (readonly [ItemTextIssue, RegExp])[] = [
  ["commit", /\bcommit\s+[0-9a-f]{6,40}\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i],
  ["branch", /\b(?:full-t3|feat|fix|chore|codex|claude|t3code|refactor|docs|release|hotfix)\/[\w./-]+|\bbranch\s+`?[\w./-]+\/[\w./-]+/i],
  ["score", new RegExp(String.raw`\b${NUM}\s*\/\s*${NUM}\s*\/\s*(?:${NUM}|[–—-])|\b\d\.\d\s*\/\s*\d|\br\d+\s*[–—-]\s*r?\d+\b|\br[1-9]\b`, "i")],
  ["model", new RegExp(String.raw`\b${MODEL}\b(?:\s*\/\s*\b${MODEL}\b)+`, "i")],
  ["path", /(?:^|[\s(`'"])(?:~|\.{1,2})?\/?(?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|md|json|ya?ml|swift|py|sh|css|html|sql)\b|\b[a-z0-9_-]*[a-z0-9_]\.(?:tsx?|jsx|mjs|swift|py)\b|(?:^|\s)~?\/(?:[\w.-]+\/){2,}/],
  ["test_count", /\b\d+\s*\/\s*\d+\s+(?:pass(?:ed|ing|es)?|tests?|checks?|green)\b|\b\d+\s+(?:tests?|checks?)\s+(?:pass(?:ed)?|green|fail(?:ed)?)\b|\b(?:typecheck|lint|tsc)\s+(?:clean|green|pass(?:es|ed)?)\b/i],
  ["bookkeeping", /^(?:Slice|Issue|Phase|Step|Milestone|Ticket|Round)\s*-?\s*\d+[a-z]?\b|\b(?:slice|issue)\s+\d+[a-z]?\b|\b(?:THR|PA|ISSUE)-\d+\b|\bPR\s*#?\d+\b/i],
  ["review_line", /^(?:Change|Council|Review|Reviews|Commit|Commits|Branch|Checks?|Tests?|Merged as)\s*:/i],
];

const BOOKKEEPING_PREFIX = /^(?:Slice|Issue|Phase|Step|Milestone|Ticket|Round|THR|PA)\s*-?\s*\d+[a-z]?\s*[:.—–-]\s*/i;
const SOURCE_LINK_SUFFIX = /\s*\(\[([^\]]*)\]\(<([^)>\s]*)>\)\)\s*$/;
const MARKDOWN_LINK = /\[[^\]\n]*\]\(<[^>\n]*>\)|\[[^\]\n]*\]\([^)\s]*\)/g;
const SEGMENT_SPLIT = /(\s+[—–]\s+|\s+--\s+|;\s+)/;
const PAREN_GROUP = /\s*\(([^()]*)\)/g;
const INLINE_TOKENS = [
  /\s+(?:in|at|on|via|from|see|as|with|to)\s+(?:commit\s+)?(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi,
  /\s*\bcommit\s+[0-9a-f]{6,40}\b/gi,
  /\s+(?:in|at|on|via|from|see|to)\s+(?:branch\s+)?`?(?:full-t3|feat|fix|chore|codex|claude|t3code|refactor|docs|release|hotfix)\/[\w./-]+`?/gi,
  /\s+(?:in|at|on|via|from|see|to)\s+`?(?:~|\.{1,2})?\/?(?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|md|json|ya?ml|swift|py|sh|css|html|sql)`?/gi,
];

// Due phrases the app's to-do parser reads (ISO date after by/on/until/before/due, relative days) and the legacy `[due: …]` tag.
const DUE_PHRASE = /\b(?:by|on|until|before|due|bis|am|target(?:ed)?(?:\s+(?:about|around))?)\s+\d{4}-\d{2}-\d{2}\b|\b(?:today|tomorrow|next week|this week)\b|\[due:[^\]\n]*\]/gi;

const DUE_LEAD = /^(?:by|on|until|before|due|bis|am)\s/i;

/** A deadline in the list's due grammar ("by 2026-12-21", "by tomorrow"), which the app's to-do parser reads. */
export function dueWords(due: string): string {
  return DUE_LEAD.test(due) ? due : `by ${due}`;
}

export const EXTRACTION_FIELDS = [
  "For wish.add and todo.add, set waiting_for_user to decision, approval or input only if the verbatim quote explicitly shows progress is blocked on the user's own choice, sign-off or answer. Ordinary assignments, future work, unclear ownership, waiting for another person, completed items and other kinds get null.",
  "Use due on either add kind only for a stated deadline. Keep the original day phrase or an explicit ISO date. Leave due null for unstated deadlines and event triggers.",
].join("\n");

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const GERMAN_DAYS = ["sonntag", "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag"];
const DAY_MS = 86_400_000;

/** The ISO day a relative deadline ("Friday", "tomorrow", "next week", "in 3 days") means when said on `said`, or null. */
export function dueDay(phrase: string, said: string): string | null {
  const base = Date.parse(`${said.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(base)) return null;
  const p = phrase.trim().toLowerCase().replace(DUE_LEAD, "").replace(/[.!]$/, "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(p)) return p;
  const day = new Date(base).getUTCDay();
  const monday = -((day + 6) % 7);
  const inN = /^in (\d{1,3}) (day|week)s?$/.exec(p);
  const named = /^(this |next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(p);
  const offset = /^(?:today|heute|tonight|eod|end of (?:the )?day)$/.test(p) ? 0
    : /^(?:tomorrow|morgen)$/.test(p) ? 1
    : /^(?:this week|end of (?:the |this )?week)$/.test(p) ? monday + 6
    : p === "next week" ? monday + 13
    : inN ? Number(inN[1]) * (inN[2] === "week" ? 7 : 1)
    : GERMAN_DAYS.includes(p) ? (GERMAN_DAYS.indexOf(p) - day + 7) % 7
    : named?.[1] === "next " ? monday + 7 + ((WEEKDAYS.indexOf(named[2]!) + 6) % 7)
    : named ? (WEEKDAYS.indexOf(named[2]!) - day + 7) % 7
    : null;
  return offset === null ? null : new Date(base + offset * DAY_MS).toISOString().slice(0, 10);
}

/** `dueWords` with a relative deadline turned into the ISO day it means when said on `said`. */
export function dueOn(due: string, said: string): string {
  const day = dueDay(due, said);
  if (!day) return dueWords(due);
  const lead = /^(on|until|before|due|bis|am)\s/i.exec(due.trim())?.[1]?.toLowerCase();
  const german = GERMAN_DAYS.includes(due.trim().toLowerCase()) || /^(heute|morgen)$/i.test(due.trim());
  return `${lead ?? (german ? "bis" : "by")} ${day}`;
}

/** `text` with its spoken `due` phrase (and the by/on before it) stated as the ISO day it means. */
export function restateDue(text: string, due: string, said: string): string {
  if (!dueDay(due, said)) return text;
  const words = due.trim().replace(DUE_LEAD, "").split(/\s+/).map(escapeRegExp).join("\\s+");
  const phrase = new RegExp(`(^|\\s)(?:(?:by|on|until|before|due|bis|am)\\s+)?${words}(?=$|[\\s,.!?;:])`, "i");
  const visible = replaceSpans(text, span => "\u0000".repeat(span.length));
  const match = phrase.exec(visible);
  if (!match) return text;
  const start = match.index + match[1]!.length;
  return text.slice(0, start) + dueOn(match[0].trim(), said) + text.slice(match.index + match[0].length);
}

/** Anchor deadlines to the source date, keeping unrecognized wording intact. */
export function withDeadline(title: string, raw: string | null, said: string): string {
  const due = raw?.replace(/\s+/g, " ").trim();
  if (!due || /<!--|-->/.test(due) || due.length > 80) return title;
  const day = dueDay(due, said);
  if (day && /\b(?:by|on|until|before|due|bis|am)\s+\d{4}-\d{2}-\d{2}\b/i.test(title)) return title;
  const restated = restateDue(title, due, said);
  if (restated !== title || (!day && title.toLowerCase().includes(due.toLowerCase()))) return restated;
  return title + " " + dueOn(due, said);
}

type Span = { start: number; end: number };

// End of the bare URL starting at `start`: balanced parentheses and closed brackets (IPv6 hosts, `a[]=` queries) stay in it, trailing punctuation does not.
function urlEnd(text: string, start: number): number {
  let end = start;
  for (let depth = 0; end < text.length && !/[\s<>"\]]/.test(text[end]!); end++) {
    if (text[end] === "[") {
      const closed = /^\[[^\s<>"[\]]*\]/.exec(text.slice(end));
      if (!closed) break;
      end += closed[0].length - 1;
    } else if (text[end] === "(") depth++;
    else if (text[end] === ")" && depth-- === 0) break;
  }
  while (end > start && /[.,;:!?]/.test(text[end - 1]!)) end--;
  return end;
}

// Markdown links and bare URLs in `text`, in order; one scan decides where every link or URL starts and ends.
function linkSpans(text: string): Span[] {
  const spans: Span[] = [];
  const link = new RegExp(MARKDOWN_LINK.source, "y");
  for (let at = 0; at < text.length; ) {
    link.lastIndex = at;
    const match = link.exec(text);
    if (match) {
      spans.push({ start: at, end: at + match[0].length });
      at += match[0].length;
    } else if (/^https?:\/\//i.test(text.slice(at, at + 8)) && (at === 0 || !/[\w/]/.test(text[at - 1]!))) {
      const end = urlEnd(text, at);
      spans.push({ start: at, end });
      at = Math.max(end, at + 1);
    } else at++;
  }
  return spans;
}

// `text` with every link and URL replaced by `fill(span text, index)`.
const replaceSpans = (text: string, fill: (span: string, index: number) => string) => {
  let out = "";
  let last = 0;
  linkSpans(text).forEach(({ start, end }, index) => {
    out += text.slice(last, start) + fill(text.slice(start, end), index);
    last = end;
  });
  return out + text.slice(last);
};

// The due phrases and Markdown links in `text` (besides its own source suffix) that no clean or rewrite may drop; links and URLs are blanked with non-spaces, so no due phrase starts in or runs across one.
export function keptPhrases(text: string, sources: readonly string[] = []): string[] {
  const own = withoutSourceSuffix(text, sources);
  const blanked = replaceSpans(own, (span) => "\u0000".repeat(span.length));
  return [...own.matchAll(MARKDOWN_LINK), ...blanked.matchAll(DUE_PHRASE)].sort((a, b) => a.index - b.index).map((m) => own.slice(m.index, m.index + m[0].length));
}

const LINK_ONLY = new RegExp(`^(?:${MARKDOWN_LINK.source})$`);

// Whether `text` still says `phrase`: a link exactly as written, a due phrase in any case.
export const saysPhrase = (text: string, phrase: string) =>
  LINK_ONLY.test(phrase) ? text.includes(phrase) : text.toLowerCase().includes(phrase.toLowerCase());

// `out` with every kept phrase of `original` it lost appended again, in their original order.
const withKeptPhrases = (original: string, out: string, sources: readonly string[]) => {
  if (!out) return out;
  const lost = keptPhrases(original, sources).filter((phrase) => !saysPhrase(out, phrase));
  return lost.length > 0 ? `${out} ${lost.join(" ")}` : out;
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const tidyEnds = (text: string) => text.replace(/^[\s,;:—–-]+/, "").replace(/[\s,;:—–(-]+$/, "").replace(/\s{2,}/g, " ").trim();

// Every content rule `text` breaks, in rule order; an empty list means the text is fine.
export function itemTextIssues(text: string): ItemTextIssue[] {
  const line = oneLine(text);
  return PATTERNS.filter(([, pattern]) => pattern.test(line)).map(([issue]) => issue);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Strips a trailing `(<source title>)` or legacy `([title](<url>))` naming the item's own source (`sources` holds its titles and URLs).
function withoutSourceSuffix(text: string, sources: readonly string[]): string {
  const own = new Set(sources.map((source) => oneLine(source).toLowerCase()).filter(Boolean));
  let out = text.replace(SOURCE_LINK_SUFFIX, (suffix, title: string, url: string) => (own.has(oneLine(title).toLowerCase()) || own.has(url.toLowerCase()) ? "" : suffix));
  for (const source of own) out = out.replace(new RegExp(String.raw`\s*\(\s*${escapeRegExp(source)}\s*\)\s*$`, "i"), "");
  return out.trim();
}

// Drops trailing segments and parentheses that carry engineering trail; keeps the first segment.
function withoutTrailSegments(text: string): string {
  // Links are masked so a URL's path never reads as trail and gets cut out of its own link.
  const links: string[] = [];
  const masked = replaceSpans(text, (link) => `\u0000${links.push(link) - 1}\u0000`);
  // Odd entries are the separators, so the kept text reads exactly as written up to the trail.
  const parts = masked.split(SEGMENT_SPLIT);
  const cut = parts.findIndex((part, index) => index > 0 && index % 2 === 0 && itemTextIssues(part).length > 0);
  let out = cut < 0 ? masked : parts.slice(0, cut - 1).join("");
  for (let pass = 0; pass < 3; pass++) out = out.replace(PAREN_GROUP, (group, inner: string) => (itemTextIssues(inner).length > 0 ? "" : group));
  return tidyEnds(out.replace(/\u0000(\d+)\u0000/g, (_, index: string) => links[Number(index)]!));
}

// Best-effort deterministic clean of an item title; may return "" when nothing owner-facing is left.
export function cleanItemTitle(text: string, sources: readonly string[] = []): string {
  let out = withoutSourceSuffix(oneLine(text), sources).replace(BOOKKEEPING_PREFIX, "");
  out = withoutTrailSegments(out);
  for (const token of INLINE_TOKENS) out = out.replace(token, "");
  return withKeptPhrases(oneLine(text), tidyEnds(out), sources);
}

// A sub-point keeps only a short owner-facing fact; one that is engineering trail at its core is dropped (null).
export function cleanSubPoint(text: string, sources: readonly string[] = []): string | null {
  const line = oneLine(text);
  if (!line || PATTERNS.some(([issue, pattern]) => issue === "review_line" && pattern.test(line))) return null;
  const unlinked = withoutSourceSuffix(line, sources);
  const out = withKeptPhrases(unlinked, withoutTrailSegments(unlinked), sources);
  const targetsHidden = replaceSpans(out, (span) => (span.startsWith("[") ? span.replace(/\]\((?:<[^>]*>|[^)]*)\)$/, "](link)") : "link"));
  return out.length >= 3 && itemTextIssues(targetsHidden).length === 0 ? out : null;
}

// The prompt block every extractor and the list cleanup share, so the model and the post-check agree.
export const ITEM_TEXT_RULES = [
  "## How items read",
  "- Write each wish or to-do as one plain sentence about what the owner wants (or must do), in the owner's own terms.",
  "- Never put engineering trail into item or detail text: no commit hashes, branch names, review or council scores, reviewer model lists, file paths, test or check counts, or slice/issue bookkeeping.",
  "- Never append the source thread or meeting name in parentheses; the app shows the source from the item's metadata.",
  `- An item has at most ${MAX_SUB_POINTS} sub-points (\`wish.detail\`). Each is a short owner-facing fact: what changed for the owner, what is still open, or what waits on the owner (e.g. \`Installed Dec 8\`, \`Waiting on you: pick a design\`). Skip details that are only engineering trail.`,
  "- Bad: `Slice 4: To-dos use the same left project list — app UI, Opus / Sol 9.5 / 9 (r3–r4), app 13f04deb4`. Good: `To-dos use the same left project list as wishes`.",
].join("\n");
