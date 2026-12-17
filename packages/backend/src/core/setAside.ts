import { isSnoozed, withoutLegacyWaitOn } from "./markers";

// The one rule for items the user set aside: parked, or not done and snoozed until a time still ahead. Extraction leaves them alone.
export const isSetAside = (item: { status: string; snoozedUntil?: string | null }, now = new Date()): boolean =>
  item.status === "parked" || (item.status !== "done" && isSnoozed(item.snoozedUntil, now));

// A user mark that makes a meeting's item an edited survivor on re-extraction, even once a snooze has passed.
export const isUserMarked = (item: { status: string; manualFields?: boolean; snoozedUntil?: string | null }): boolean =>
  !!item.manualFields || item.status === "parked" || Boolean(item.snoozedUntil);

// Lines of the to-dos set aside: parked ones and every task nested under them.
export const setAsideTodoLines = (tasks: readonly { line: number; endLine: number; status: string }[]): Set<number> => {
  const lines = new Set<number>();
  let parkedThrough = 0;
  for (const task of tasks) {
    if (task.line > parkedThrough && task.status !== "parked") continue;
    lines.add(task.line);
    if (task.status === "parked") parkedThrough = Math.max(parkedThrough, task.endLine);
  }
  return lines;
};

// The key a new item's title is matched against set-aside titles with, so extraction can't re-add one word for word.
const SOURCE_LINK = /\s*\(\[[^\]]*\]\(<(?:pa-meeting:\/\/\d+|https?:\/\/[^>]+|t3-thread:\/\/[^>]+)>\)\)\s*$/;
export const titleKey = (text: string): string => withoutLegacyWaitOn(text).replace(SOURCE_LINK, "").replace(/\s+/g, " ").trim().toLowerCase();
