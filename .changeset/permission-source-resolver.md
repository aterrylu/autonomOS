---
"@autonomos/server": patch
"@autonomos/core": patch
---

One function now decides every agent's permission. Each spawn logs where its permission came from (your default, a template, an explicit request, or its own record), and the agent's record remembers it. Restarts no longer relabel an agent's permission as explicitly requested.
