---
"@autonomos/server": patch
---

Release notes and the "upgrade not available" hint now pipe the installer to bash (`curl … install.sh | bash`). The installer needs bash, and on Debian/Ubuntu plain `sh` is dash, where the old command failed.
