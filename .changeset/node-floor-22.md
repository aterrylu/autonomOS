---
"@autonomos/server": minor
---

**Node 20 is no longer supported.** autonomOS now needs Node.js 22.22.2 or newer (and, on Node 24, 24.15 or newer: see the LTS note), the oldest versions its signed-release verifier's dependencies support. The installer checks the full version and stops with a message saying what to install. On an older Node, install the current LTS (`brew install node` on a Mac, or see nodejs.org) and run the install again. Releases are now built and tested on one pinned Node (26), and CI also runs the server's tests on exactly 22.22.2.
