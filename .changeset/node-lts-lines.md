---
"@autonomos/server": minor
---

**autonomOS now runs only on supported Node.js LTS releases: 22.22.2+, 24.15+ or 26+.** Node 23 and 25, and Node 24 below 24.15, are no longer accepted, because the code autonomOS uses to check signed releases doesn't support them. The installer says so and tells you what to install. `autonomos upgrade` and the dashboard's update button now check too, including the Node your installed service runs on when it differs from your shell's: if a new release doesn't support it, the update is refused before anything changes, the current version keeps running, and the message says which Node to install.
