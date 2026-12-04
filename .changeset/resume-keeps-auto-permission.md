---
"@autonomos/server": patch
"@autonomos/core": patch
---

Resuming a Claude Code agent set to `auto` (or `dontAsk`) no longer relaunches it in manual mode. Resume used to send back an approximate old-style mode label, and for these settings that label was "ask", so the agent came back asking for permission and its saved setting changed to manual. Agents and the API also stop reporting such agents as "ask": the old-style `permissionMode` field now appears only when it describes the setting exactly, and the agent's real setting is always in `permission`.
