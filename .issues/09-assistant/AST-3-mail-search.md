---
id: AST-3
status: draft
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
