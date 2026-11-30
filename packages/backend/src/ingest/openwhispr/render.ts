import { toSingleLine } from "@pa/shared";
import { stringify } from "yaml";
import { z } from "zod";
import { type OpenWhisprNote } from "./db";

const Chunks = z.array(z.object({
  text: z.string(),
  source: z.string().nullish(),
  timestamp: z.number().min(0).nullish(),
  speaker: z.union([z.string(), z.number()]).nullish(),
}));

function parseChunks(text: string) {
  try {
    const chunks = Chunks.safeParse(JSON.parse(text));
    if (chunks.success) return chunks.data;
  } catch {
    return null;
  }
  return null;
}

function formatTime(seconds: number): string {
  const time = Math.floor(seconds);
  const hours = Math.floor(time / 3600);
  const minutes = Math.floor(time / 60) % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${hours > 0 ? `${pad(hours)}:` : ""}${pad(minutes)}:${pad(time % 60)}`;
}

export function renderTranscript(note: OpenWhisprNote, selfLabel: string, routedProject: string | null, extraParticipants: readonly string[] = []) {
  const chunks = parseChunks(note.transcript);
  const epochThreshold = 1e11;
  const epochStart = (chunks ?? []).reduce((start, { timestamp }) =>
    timestamp !== undefined && timestamp !== null && timestamp >= epochThreshold ? Math.min(start, timestamp) : start, Infinity);
  const speakers = new Map<string, string>();
  const blocks: { identity: string; label: string; start: number; last: number; text: string }[] = [];
  for (const chunk of chunks ?? []) {
    const text = chunk.text.trim();
    if (!text) continue;
    const speaker = String(chunk.speaker ?? "");
    const isSelfMic = chunk.source === "mic" && !speaker;
    const identity = isSelfMic ? "mic" : `${chunk.source ?? "system"}:${speaker}`;
    const fallback = chunk.source === "mic" ? `Mic ${speaker.replace(/^mic-/i, "")}` : `Speaker ${speakers.size + 1}`;
    const label = isSelfMic ? selfLabel : note.speakers.get(speaker) ?? speakers.get(identity) ?? fallback;
    if (!isSelfMic && !note.speakers.has(speaker) && !speakers.has(identity) && chunk.source !== "mic") speakers.set(identity, label);
    const previous = blocks.at(-1);
    const timestamp = chunk.timestamp ?? 0;
    const time = timestamp >= epochThreshold ? (timestamp - epochStart) / 1000 : chunk.timestamp ?? previous?.last ?? 0;
    if (previous?.identity === identity && time >= previous.last && time - previous.last <= 5) {
      previous.text += ` ${text}`;
      previous.last = time;
    } else {
      blocks.push({ identity, label, start: time, last: time, text });
    }
  }
  const frontmatter = stringify({
    openwhispr_id: note.id,
    created_at: note.created_at,
    routed_project: routedProject,
    participants: [...new Set([...blocks.map(({ label }) => label), ...extraParticipants])],
  });
  const body = chunks === null ? note.transcript : blocks.map(
    ({ label, start, text }) => `[${formatTime(start)}] ${toSingleLine(label)}: ${text}`).join("\n\n");
  const text = chunks === null ? note.transcript : chunks.map((chunk) => chunk.text).join(" ");
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  return { markdown: `---\n${frontmatter}---\n\n${body.trimEnd()}\n`, body, wordCount };
}

export function meetingSummaryLine(noteId: number, summary: string): string {
  return `<!-- pa:meeting:${noteId} one_line_summary: ${toSingleLine(summary, 400)} -->`;
}

export function readMeetingSummary(noteId: string, markdown: string): string | undefined {
  const prefix = `<!-- pa:meeting:${noteId} one_line_summary: `;
  const line = markdown.split("\n", 1)[0]?.trimEnd();
  if (line?.startsWith(prefix) && line.endsWith(" -->")) return line.slice(prefix.length, -4);
}
