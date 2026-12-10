---
id: PRV-1
title: Connected account emails are blurred until clicked
status: in-progress (merged 5234b2873; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-01)
"When I'm connected via one of the calendars, it should not automatically show the email address associated, but have it blurred — only when clicking on it you can unblur it."

## Pointers
- `src/components/integrations/CalendarsPane.tsx:87-99` renders `account.email` in clear text.
- Audit the same pattern elsewhere: other connectors (Outlook/HUB calendar, Google, GitHub login, Notion/Slack etc.), account/sign-in rows, Settings → account, onboarding — anywhere a connected account's email is shown.

## Draft acceptance
- One shared component (e.g. `SensitiveText`) used everywhere a connected account's email is displayed: blurred by default (not readable, also not in a screenshot), click/Enter/Space reveals, clicking again (or leaving the view) blurs again; reveal state never persisted.
- Accessible: a button labelled "Show email address" (i18n), the hidden value not exposed to screen readers or tooltips/`title` while blurred; selection/copy disabled while blurred.
- Reduced motion: no blur transition animation.
- Tests cover the component and that CalendarsPane no longer renders the plain address on first paint.

## Implementation (2026-12-02, merged 5234b2873 into full-t3/pa-app-rework)
- `src/components/ui/SensitiveText.tsx`: `SensitiveText` (masked, blurred placeholder; the real value is never in the DOM, aria or `title` while blurred; click toggles; a new value or remount blurs again; nothing persisted; `motion-reduce:transition-none`) and `SensitiveSentence` for translated "Connected as {{account}}" lines. `interactive={false}` renders a non-focusable mask (dialog titles).
- Applied: CalendarsPane (Google/Microsoft/HUB accounts, Apple sources, disconnect dialog titles), connector login rows, Gmail/Slack approval cards (From/As, identity lines), ProfileMenu, Settings → Account.
- Not blurred (decided): other people's emails, ShareNoteDialog owner row, AcceptInvitationModal mismatch message, sign-in forms.
- Settings search (SET-1) indexes only static strings, so account values never enter it.
