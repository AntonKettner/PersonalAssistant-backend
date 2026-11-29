---
id: AST-3
status: decided (connector route), waiting on connector sign-in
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

