---
"@autonomos/server": patch
"@autonomos/core": patch
"@autonomos/dashboard": patch
---

Agent records now store a permission in one form only: the runtime's own values. A template's old-style `permissionMode` no longer overrides your default permission. The agent tells you when this happens, and creating a template with one says it wasn't saved. Re-saving such a template in the dashboard no longer turns it into a real permission.
