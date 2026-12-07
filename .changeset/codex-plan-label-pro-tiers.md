---
"@autonomos/dashboard": patch
---

Codex usage panel: the plan pill no longer shows an inferred quota multiplier. OpenAI's Pro tiers are now Pro 100 / Pro 200 / Pro 500 while the usage endpoint still reports only `prolite` / `pro`, so those show as "Pro Lite" / "Pro" instead of the outdated "Pro 5x" / "Pro 20x". A readable reported label such as "Pro 100" now keeps its space instead of rendering as "Pro-100".
