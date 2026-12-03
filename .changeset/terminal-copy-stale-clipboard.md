---
"@autonomos/dashboard": patch
---

Copying text in an agent's terminal (Claude Code's select-to-copy) no longer leaves something old or unrelated on your clipboard. Opening a pane, reloading, or reconnecting after a network blip used to replay earlier copies onto the clipboard, and a pane you weren't looking at could overwrite it. Now only a copy you just made in the pane you're using reaches the clipboard. When the browser refuses a copy (Safari allows only about a second after your selection, which a remote server often misses), the "Copy failed" message is now a button: click it to copy.
