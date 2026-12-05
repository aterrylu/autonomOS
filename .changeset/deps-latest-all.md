---
"@autonomos/server": patch
---

Every dependency is on its latest version, including the dashboard's build tools (Vite 8, TypeScript 7) and its layout and test libraries. A request that asks to upgrade a connection to something other than a WebSocket now gets a clear refusal instead of being left open.
