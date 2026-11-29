---
id: AST-3
status: specced
priority: P1
repo: openwhispr-pa
---

# AST-3 — Assistant searches the user's Outlook mail

Source: user, 2026-11-29. Mail search (find, summarize, answer from email) is the main reason for Outlook access.

## Constraint
The user's Microsoft 365 tenant requires admin approval for Mail/Calendar scopes on apps an admin hasn't approved (seen with the Microsoft Graph Command Line Tools public client). An existing internal hub app already has approved mail access.

## Options (in order of preference)
1. Reuse the hub's existing access through its MCP connector (listed as "HUB" among the user's claude.ai connectors): the assistant's delegate lane hands mail questions to a T3 Code thread that can call the connector. Needs the user to sign in to the connector once; then list its tools and add a "mail" route.
2. Apple Mail via macOS Internet Accounts (Exchange) if Apple's client is already approved in the tenant; add a local mail search source to the assistant context.
3. A dedicated Entra app (Mail.Read + Calendars.Read, delegated) approved once by the tenant admin.

## Open
- Which tools the hub connector exposes (search, read message, thread).

## Decision (2026-11-29)
- Tried: Microsoft Graph Command Line Tools public client and Apple Internet Accounts — both need tenant admin approval.
- Chosen: the already admin-approved connector (Microsoft 365 or HUB in the user's claude.ai connectors). Mail and calendar questions go through the delegate lane to a Claude-based T3 thread that uses the connector; the result returns through the thread-finished ping and the normal output rule.
- Not now: reading the local new-Outlook cache (undocumented format), asking the admin for a dedicated app.

## Design (2026-11-29, connector signed in)
- The installed `claude` CLI loads the user's claude.ai connectors; `claude.ai Microsoft 365` is connected and exposes only read tools: `outlook_email_search`, `outlook_calendar_search`, `read_resource`, `search_people`, `get_me`, `get_granted_scopes`, `find_meeting_availability`, `outlook_find_available_time`, `chat_message_search`, `teams_list_*`, `sharepoint_*` (prefix `mcp__claude_ai_Microsoft_365__`).
- **Settings → Integrations → Calendars:** under Microsoft Calendar an alternative row "Through your Claude connector (Microsoft 365)" with live status (connected / needs sign-in / CLI missing) read from the CLI, a "Sign in at claude.ai" button (opens `https://claude.ai/settings/connectors`) and an on/off switch. Same pattern for Google (Gmail / Google Calendar connectors) so the own-client dialog becomes optional.
- **Assistant:** a new lane `connector` (Full role) for mail/calendar/people/Teams questions, picked by verb/noun shortcuts ("mail", "email", "Kalender", "Termin", "Teams") or the router. It runs `claude -p` (stream-json) with `--allowedTools` set to the read tools above only, everything else disallowed, no session persistence, the same auth checks as LLM-1; streams the answer with citations of message subjects/dates; never sends or changes anything.
- **Later:** calendar events from the connector as Signal C for meeting detection and attendee prefill.

