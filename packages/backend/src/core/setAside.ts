import { isSnoozed } from "./markers";

// The one rule for items the user set aside: parked, or not done and snoozed until a time still ahead. Extraction leaves them alone.
export const isSetAside = (item: { status: string; snoozedUntil?: string | null }, now = new Date()): boolean =>
  item.status === "parked" || (item.status !== "done" && isSnoozed(item.snoozedUntil, now));

// A user mark that makes a meeting's item an edited survivor on re-extraction, even once a snooze has passed.
export const isUserMarked = (item: { status: string; snoozedUntil?: string | null }): boolean =>
  item.status === "parked" || Boolean(item.snoozedUntil);

// The key a new item's title is matched against set-aside titles with, so extraction can't re-add one word for word.
export const titleKey = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
