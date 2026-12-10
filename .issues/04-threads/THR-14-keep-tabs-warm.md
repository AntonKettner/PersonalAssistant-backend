---
id: THR-14
title: Keep tabs warm — instant switching between Threads, Wishes, To-dos, Activity
status: in-progress (merged app 88f07ce1f; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-08)
The app often feels slow, as if nothing is kept warm or preloaded on hover, especially switching between Threads, Wishes, To-dos and Activity.

## Today (`full-t3/pa-app-rework`)
- `ThreadsView.tsx` renders only the active tab (`activeTab === "wishes" && <ChatWishesView …/>`), so switching unmounts the old tab and the new one mounts empty, refetches, and shows "Loading…".
- Each view owns its polling (`useChatWishes`, `usePaPolled`), so Wishes, To-dos and Activity each fetch the wishes list separately.

## Draft acceptance
- One shared data cache (per endpoint: wishes list, to-dos, activity) that outlives the tabs; a tab mounts with cached data instantly and revalidates in the background (stale-while-revalidate).
- Hovering or focusing a tab trigger prefetches that tab's data (and its lazy chunk, if code-split).
- Tab switch shows content in under 100 ms when data was loaded before; no "Loading…" flash on revisit.
- Polling continues only for the visible panel (keep the existing visibility rule), but cached data stays.
- Check the main nav (Home, Meetings, Threads, …) for the same pattern and apply it there too.
