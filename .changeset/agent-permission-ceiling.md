---
"@autonomos/server": minor
---

An agent can no longer start another agent with more autonomy than your default permission for that runtime. A request for more is refused with an error that says why, and you get a notice in the bell. This covers asking directly, using a template, and resuming a stopped agent. The same limit applies when an agent creates a template. You can still pick any permission from the dashboard. The old `permissionMode` field is no longer shown to agents. It still works and tells the caller to use `permission`.
