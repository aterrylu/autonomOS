#!/usr/bin/env bash
# autonomOS installer.
#
# Usage:
#   curl -fsSL https://autonomos.terrylu.cloud/install.sh | bash
#
# Environment variables:
#   VERSION               Install a specific release (e.g. VERSION=0.5.0) instead
#                         of the latest. Also the manual-downgrade path.
#   INSTALL_PREFIX        Install root (default: $HOME/.local)
#   BUNDLE_URL            Where to fetch the tarball + SHA256SUMS from (a mirror).
#                         Default: the GitHub release for VERSION, or for the latest
#                         tag (resolved once, before downloading). With VERSION set,
#                         the signed build record must be for that version; without
#                         it, the version the bundle names is checked — which can't
#                         rule out a mirror serving an older genuine release.
#   SKIP_INSTALL_SERVICE  Skip running `autonomos install-service` post-install (test/CI)
#   SKIP_NODE_CHECK       Skip the node-version check (test/CI; the bundle still needs node)
#   AUTONOMOS_SKIP_PROVENANCE=1
#                         Install WITHOUT checking the release's signed build
#                         record (mirrors, air-gapped installs). Loud; never silent.
#   VERIFIER_URL          Where to fetch the provenance verifier from (default:
#                         next to this script, else the install site). Whatever
#                         the source, it must match VERIFIER_SHA256 below.
#
# What it does:
#   1. Detect OS+arch via uname
#   2. Require a supported node, NODE_ACCEPTED (the bundle is a Node-runtime JS bundle, not a static binary)
#   3. Download autonomos-<platform>.tar.gz from the release
#   4. Verify SHA256 against SHA256SUMS in the same release, then the release's
#      signed build record (Sigstore provenance, ADR-126): the tarball must have
#      been built by aterrylu/autonomOS's release.yml at that version's tag.
#      A new install FAILS CLOSED — if it can't be checked, nothing installs.
#   5. Extract to a staging dir, write install.json (the install-shape marker,
#      ADR-077), then atomically swap it in at $INSTALL_PREFIX/share/autonomos/
#      (an existing install is kept at share/autonomos.previous — `autonomos
#      rollback` swaps back)
#   6. Write a wrapper at $INSTALL_PREFIX/bin/autonomos that execs node + the bundle
#   7. First install: run `autonomos install-service` to set up the OS-native
#      daemon. Re-run on an existing install: restart the service into the new
#      bundle instead (re-running this script IS the supported upgrade fallback).

set -euo pipefail

INSTALL_PREFIX="${INSTALL_PREFIX:-$HOME/.local}"
RELEASE_REPO="aterrylu/autonomOS"

# sha256 of scripts/verify-provenance.mjs — maintained by `make verifier`, and
# CI fails if it drifts from the file. The site serves both from one deploy.
readonly VERIFIER_SHA256="1bf534a45e6369d10e7e34a17cff78b87800e102e7915b1afe7cb00d2dc625d5"


# ── platform detection ────────────────────────────────────────────────────
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64)   PLATFORM=darwin-arm64 ;;
  Darwin/x86_64)  PLATFORM=darwin-x64 ;;
  Linux/x86_64)   PLATFORM=linux-x64 ;;
  Linux/aarch64)  PLATFORM=linux-arm64 ;;
  *)
    echo "Unsupported platform: $(uname -s)/$(uname -m)" >&2
    exit 1
    ;;
esac
echo "[install] Detected platform: $PLATFORM"

# ── node version check ────────────────────────────────────────────────────
# Supported LTS lines, with deliberately NO upper bound: the newest line's entry
# accepts every later major (ADR-164 refuses only the gaps the bundled code
# disclaims, 23.x, 24.0-24.14 and 25.x; it adds no ceiling). The bundle's one native
# dependency (node-pty >= 1.1.0) is node-addon-api/N-API based, so its binary is
# ABI stable across Node majors and keeps loading on Node releases that postdate
# this installer. Do not reintroduce a ceiling or pin: the ERR_DLOPEN_FAILED
# "compiled against a different Node.js version (NODE_MODULE_VERSION ...)" class
# of bug came from the old nan-based node-pty@1.0.0, not from this check.
#
# The accepted Node versions (ADR-164, refining ADR-163): one full version
# per supported LTS line, ascending. A Node is accepted at or above the entry
# for its own major, or at or above the LAST entry (every later major). That
# is exactly what the bundled @sigstore packages declare in `engines.node`
# (^22.22.2 || ^24.15.0 || >=26.0.0), so 23.x, 24.0-24.14 and 25.x are refused.
# This line is the ONE source: the release build copies it into the bundle (an
# upgrade checks the target's copy, packages/server/src/nodeSupport.ts), CI's
# node-floor job runs the suites on its first entry, and
# scripts/node-version.test.ts fails if any bundled dependency's engines range
# excludes a version it accepts. Keep it one literal line.
NODE_ACCEPTED="22.22.2 24.15.0 26.0.0"

# True when version $1 is lower than version $2 (both major.minor.patch;
# a missing part counts as 0, a pre-release suffix is ignored).
version_lt() {
  local IFS=.
  local -a a b
  read -r -a a <<<"${1%%-*}"
  read -r -a b <<<"${2%%-*}"
  local i
  for i in 0 1 2; do
    if (( 10#${a[i]:-0} < 10#${b[i]:-0} )); then return 0; fi
    if (( 10#${a[i]:-0} > 10#${b[i]:-0} )); then return 1; fi
  done
  return 1
}

NODE_ACCEPTED_LAST=""
for _entry in $NODE_ACCEPTED; do NODE_ACCEPTED_LAST=$_entry; done

# What `node -p process.versions.node` prints: X.Y.Z, maybe a -pre suffix.
# Anything else is refused before any arithmetic: `(( 10#garbage ))` is an
# error that an `if` reads as false, which would ACCEPT it.
NODE_VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-.*)?$'

# True when NODE_ACCEPTED accepts version $1 (the twin of nodeAccepted() in
# packages/server/src/nodeSupport.ts; the guard runs both on the same versions).
node_accepted() {
  [[ "$1" =~ $NODE_VERSION_RE ]] || return 1
  local entry
  if ! version_lt "$1" "$NODE_ACCEPTED_LAST"; then return 0; fi
  for entry in $NODE_ACCEPTED; do
    if (( 10#${1%%.*} == 10#${entry%%.*} )) && ! version_lt "$1" "$entry"; then
      return 0
    fi
  done
  return 1
}

# "22.22.2+, 24.15+ or 26+" (the same text as nodeAcceptedText()).
NODE_LTS_TEXT=""
for _entry in $NODE_ACCEPTED; do
  _shown=${_entry%.0}
  _shown=${_shown%.0}+
  if [[ -z "$NODE_LTS_TEXT" ]]; then NODE_LTS_TEXT=$_shown
  elif [[ "$_entry" == "$NODE_ACCEPTED_LAST" ]]; then NODE_LTS_TEXT="$NODE_LTS_TEXT or $_shown"
  else NODE_LTS_TEXT="$NODE_LTS_TEXT, $_shown"
  fi
done
unset _entry _shown

NODE_INSTALL_HELP="To install one:

  macOS:    brew install node
  Linux:    https://nodejs.org/en/download/package-manager"

if [[ "${SKIP_NODE_CHECK:-0}" != "1" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    cat >&2 <<EOF
Error: Node.js is required: an LTS release, $NODE_LTS_TEXT.

The autonomOS bundle is a Node-runtime JS application (the static-binary path
is blocked on a Bun/node-pty ABI issue, tracked separately).
$NODE_INSTALL_HELP
EOF
    exit 1
  fi
  NODE_VERSION=$(node -p 'process.versions.node') || {
    echo "Error: node is on PATH but failed to run ($(command -v node))." >&2
    exit 1
  }
  if [[ ! "$NODE_VERSION" =~ $NODE_VERSION_RE ]]; then
    echo "Error: couldn't read the Node.js version (\`node -p process.versions.node\` printed '$NODE_VERSION'). Use an LTS release: $NODE_LTS_TEXT." >&2
    exit 1
  fi
  if ! node_accepted "$NODE_VERSION"; then
    cat >&2 <<EOF
Error: autonomOS doesn't support Node.js v$NODE_VERSION.
Use an LTS release: $NODE_LTS_TEXT. The code autonomOS bundles supports only those.
$NODE_INSTALL_HELP
EOF
    exit 1
  fi
fi

# Is `tailscale serve` still forwarding to this machine's PORT? (ADR-158)
# autonomOS no longer runs behind serve: with serve still forwarding, every
# tailnet visitor would arrive as loopback (exempt from the new-device lock).
# Returns 0 = forwarding, 1 = not forwarding (or no Tailscale installed),
# 2 = couldn't tell (e.g. tailscaled stopped: its serve config comes back
# with the daemon, so the caller treats "can't tell" like "forwarding", #549).
serve_forwards_port() {
  local port="$1" ts
  ts=$(command -v tailscale 2>/dev/null || true)
  if [[ -z "$ts" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
    ts=/Applications/Tailscale.app/Contents/MacOS/Tailscale
  fi
  [[ -n "$ts" ]] || return 1
  # Capture first: piping into `grep -q` under pipefail can fail with SIGPIPE
  # when grep exits early on a match, which would read as "not forwarding",
  # the one answer that must never be wrong here (nox, #548).
  local out
  out=$("$ts" serve status 2>/dev/null) || return 2
  grep -Eq "proxy (https?://)?(127\.0\.0\.1|localhost|\[::1\])?:?${port}([^0-9]|$)" <<<"$out"
}

# ── claude pre-flight ─────────────────────────────────────────────────────
# Claude Code is the daemon's REQUIRED default provider: the server refuses
# to boot without it (run.ts provider validation, process.exit(1)), and
# under the supervisor's Restart=always + no start-limit that becomes an
# infinite crash-loop whose only symptom is post-install's "daemon didn't
# become responsive" — the real cause buried in a log a newcomer has never
# heard of. Fail HERE, before anything is downloaded, with the prerequisite
# named. SKIP_CLAUDE_CHECK=1 skips (same convention as SKIP_NODE_CHECK) for
# operators who install the server first and Claude Code second, eyes open.
# Mirrors the server's own binary resolution (providers/shared.ts
# BINARY_DIRS), which probes these dirs BEFORE falling back to PATH — a
# plain `command -v` would refuse installs on boxes where the daemon boots
# fine (claude in ~/.local/bin but not on the installing shell's PATH).
# nvm versioned bins are the one gap; one is on PATH whenever nvm is
# loaded, which it must be for the node check above to have passed.
claude_available() {
  command -v claude >/dev/null 2>&1 && return 0
  for d in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME/.npm-global/bin" \
           "$HOME/.cargo/bin" "$HOME/.volta/bin" \
           /usr/local/bin /opt/homebrew/bin /snap/bin /usr/bin; do
    [[ -x "$d/claude" ]] && return 0
  done
  return 1
}

if [[ "${SKIP_CLAUDE_CHECK:-0}" != "1" ]]; then
  if ! claude_available; then
    cat >&2 <<'EOF'
Error: Claude Code is required and was not found on PATH.

autonomOS spawns and manages Claude Code sessions — the server will not
start without the `claude` CLI installed (and logged in):

  1. Install it:   https://claude.com/claude-code
                   (npm: npm install -g @anthropic-ai/claude-code)
  2. Log in once:  run `claude` and complete the login
  3. Re-run this installer.

Installing the server first anyway (e.g. claude arrives later)? Re-run with:
  SKIP_CLAUDE_CHECK=1 — the daemon will crash-loop until claude exists.
EOF
    exit 1
  fi
fi

# ── which release ──────────────────────────────────────────────────────────
# The version being installed, which the signed build record must name.
# Resolved BEFORE anything downloads, so the tarball and SHA256SUMS come from
# one release even if a new one is published mid-install.
RELEASE_VERSION="${VERSION:-}"
RELEASE_VERSION="${RELEASE_VERSION#v}"
if [[ -z "$RELEASE_VERSION" && -z "${BUNDLE_URL:-}" ]]; then
  # GitHub's redirect names the latest tag: no API call, no rate limit.
  # (`|| true`: pipefail would otherwise exit before the error below.)
  LATEST_LOC=$(curl -fsSI "https://github.com/$RELEASE_REPO/releases/latest/download/SHA256SUMS" 2>/dev/null \
    | tr -d '\r' | awk 'tolower($1) == "location:" { print $2; exit }' || true)
  if [[ "$LATEST_LOC" =~ /releases/download/v([^/]+)/ ]]; then
    RELEASE_VERSION="${BASH_REMATCH[1]}"
  else
    echo "Error: couldn't determine the latest autonomOS release from GitHub." >&2
    echo "  Check your connection, or install a specific one: VERSION=x.y.z" >&2
    exit 1
  fi
fi
if [[ -z "${BUNDLE_URL:-}" ]]; then
  BUNDLE_URL="https://github.com/$RELEASE_REPO/releases/download/v${RELEASE_VERSION}"
fi

# ── download ──────────────────────────────────────────────────────────────
TARBALL="autonomos-${PLATFORM}.tar.gz"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "[install] Downloading ${BUNDLE_URL}/${TARBALL}..."
curl -fsSL -o "$TMP/$TARBALL" "${BUNDLE_URL}/${TARBALL}"

echo "[install] Downloading SHA256SUMS..."
curl -fsSL -o "$TMP/SHA256SUMS" "${BUNDLE_URL}/SHA256SUMS"

# ── checksum verification ─────────────────────────────────────────────────
echo "[install] Verifying SHA256..."
# `|| true`: under set -o pipefail a no-match grep would kill the script
# before the explanatory error below can print.
EXPECTED=$(grep " ${TARBALL}\$" "$TMP/SHA256SUMS" | awk '{print $1}' || true)
if [[ -z "$EXPECTED" ]]; then
  echo "Error: ${TARBALL} not found in SHA256SUMS" >&2
  exit 1
fi
ACTUAL=$(shasum -a 256 "$TMP/$TARBALL" | awk '{print $1}')
if [[ "$EXPECTED" != "$ACTUAL" ]]; then
  echo "Error: checksum mismatch" >&2
  echo "  expected: $EXPECTED" >&2
  echo "  actual:   $ACTUAL" >&2
  exit 1
fi
echo "[install] ✓ Checksum OK"

# ── the bundle must be the version it's installed as ────────────────────────
# A writer can put tag vN on an OLD commit on main: it builds and signs
# genuinely, as old code. Installed as vN, that's a downgrade that then never
# updates. Not a provenance check, so AUTONOMOS_SKIP_PROVENANCE doesn't skip it.
BUNDLE_VERSION=$( { tar -xzOf "$TMP/$TARBALL" ./package.json 2>/dev/null \
    || tar -xzOf "$TMP/$TARBALL" package.json 2>/dev/null; } \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).version||""))}catch{}})' 2>/dev/null || true)
if [[ ! "$BUNDLE_VERSION" =~ ^[0-9A-Za-z.+-]+$ ]]; then
  echo "Error: couldn't read the version inside the downloaded bundle (node is needed to read it). Nothing was installed." >&2
  exit 1
fi
if [[ -z "$RELEASE_VERSION" ]]; then
  # A custom BUNDLE_URL with no VERSION: take the version the bundle names.
  # The signed build record still has to be for THAT tag; what this can't
  # rule out is a mirror serving an older genuine release. Set VERSION to pin.
  RELEASE_VERSION="$BUNDLE_VERSION"
  echo "[install] (no VERSION given — installing it as v$RELEASE_VERSION, the version the bundle names)"
elif [[ "$BUNDLE_VERSION" != "$RELEASE_VERSION" ]]; then
  echo "Error: the v$RELEASE_VERSION download contains v$BUNDLE_VERSION. Nothing was installed." >&2
  echo "  A release's bundle always matches its tag; please report it: https://github.com/$RELEASE_REPO/issues" >&2
  exit 1
fi

# ── provenance (ADR-126) ──────────────────────────────────────────────────
# The checksum only proves the download matches SHA256SUMS — and both come
# from the same release, so whoever can replace one can replace both. The
# signed build record proves WHO built it: only aterrylu/autonomOS's
# release.yml, running on this version's tag, can obtain the signature.
# A new install fails closed: invalid AND can't-check both refuse.
provenance_refuse() {
  echo "" >&2
  echo "Error: $1" >&2
  echo "  Nothing was installed." >&2
  echo "  $2" >&2
  echo "  To install anyway, without this check: AUTONOMOS_SKIP_PROVENANCE=1" >&2
  exit 1
}
if [[ "${AUTONOMOS_SKIP_PROVENANCE:-0}" == "1" ]]; then
  cat >&2 <<'EOF'

[install] ⚠️  ─────────────────────────────────────────────────────────────
[install] ⚠️  AUTONOMOS_SKIP_PROVENANCE=1: NOT checking this release's signed
[install] ⚠️  build record. Only the checksum was verified, and it comes from
[install] ⚠️  the same place as the download. Use this only for a mirror or
[install] ⚠️  an air-gapped install you trust.
[install] ⚠️  ─────────────────────────────────────────────────────────────

EOF
else
  if ! command -v node >/dev/null 2>&1; then
    provenance_refuse "node is needed to check the signed build record." \
      "Install a Node.js LTS release ($NODE_LTS_TEXT; the server needs it too), then re-run."
  fi
  VERIFIER="$TMP/verify-provenance.mjs"
  SELF="${BASH_SOURCE[0]:-}"
  if [[ -z "${VERIFIER_URL:-}" && -n "$SELF" && -f "$(dirname "$SELF")/verify-provenance.mjs" ]]; then
    cp "$(dirname "$SELF")/verify-provenance.mjs" "$VERIFIER"
  else
    # Piped (curl | bash): fetch the copy deployed alongside this script.
    curl -fsSL -o "$VERIFIER" "${VERIFIER_URL:-https://autonomos.terrylu.cloud/verify-provenance.mjs}" \
      || provenance_refuse "couldn't download the build-record verifier." \
        "Check your connection and re-run."
  fi
  GOT_VERIFIER=$(shasum -a 256 "$VERIFIER" | awk '{print $1}')
  if [[ "$GOT_VERIFIER" != "$VERIFIER_SHA256" ]]; then
    provenance_refuse "the build-record verifier doesn't match the checksum pinned in this installer." \
      "If the installer was just updated, the site may still be serving the old verifier: wait a few minutes and re-run."
  fi

  if [[ ${#VERIFIER_SHA256} -ne 64 ]]; then
    provenance_refuse "this installer has no valid verifier checksum." "Please report it."
  fi

  echo "[install] Checking the signed build record (v$RELEASE_VERSION)..."
  set +e
  PROV_OUT=$(node "$VERIFIER" --file "$TMP/$TARBALL" --name "$TARBALL" \
    --version "$RELEASE_VERSION" --repo "$RELEASE_REPO" \
    --tuf-cache "$TMP/sigstore-tuf" 2>"$TMP/verifier.err")
  PROV_RC=$?
  set -e
  # The verdict is the LAST stdout line; stderr (warnings, a crash's stack)
  # stays out of it. Accept only exit 0 AND the literal word.
  PROV_LINE=$(printf '%s\n' "$PROV_OUT" | tail -n 1)
  PROV_WHY=$(printf '%s' "${PROV_LINE#*: }" | cut -c1-300)
  if [[ "$PROV_RC" -eq 0 && "$PROV_LINE" == "verified" ]]; then
    echo "[install] ✓ Signed build record verified (built by $RELEASE_REPO release.yml at v$RELEASE_VERSION, from a commit on main)"
  else
    case "$PROV_RC" in
      10) provenance_refuse "this download doesn't match its signed build record ($PROV_WHY)." \
            "It may have been tampered with — please report it: https://github.com/$RELEASE_REPO/issues" ;;
      11) provenance_refuse "couldn't check this download's signed build record ($PROV_WHY)." \
            "If GitHub or Sigstore was unreachable or rate-limited, re-run later (for a rate limit, the reason above says when it resets). If no record was found, this file isn't an official build (only the very first release, v0.0.1, predates signing): don't install it, and please report where it came from." ;;
      *)  echo "$(tail -n 3 "$TMP/verifier.err" 2>/dev/null | cut -c1-300)" >&2
          provenance_refuse "the build-record verifier failed unexpectedly (exit $PROV_RC)." \
            "This is a bug in the installer, not your download: please report it at https://github.com/$RELEASE_REPO/issues" ;;
    esac
  fi
fi

# ── extract (stage-and-swap, ADR-077) ─────────────────────────────────────
# Never extract over a live bundle: an overlay leaves files deleted between
# versions on disk forever (stale native addons, every old dashboard asset),
# and a half-written overlay under a running daemon serves mixed versions.
# Extract to a sibling staging dir, then swap with atomic renames — the same
# discipline `autonomos upgrade` uses. The displaced install stays at
# .previous for `autonomos rollback`.
INSTALL_DIR="$INSTALL_PREFIX/share/autonomos"
STAGE_DIR="$INSTALL_DIR.new"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
echo "[install] Extracting..."
tar -xzf "$TMP/$TARBALL" -C "$STAGE_DIR"

# The install-shape marker: the updater trusts this record instead of
# guessing from paths. Must be written BEFORE the swap so the bundle always
# describes itself.
cat > "$STAGE_DIR/install.json" <<EOF
{
  "mode": "bundle",
  "prefix": "$INSTALL_PREFIX",
  "installedBy": "install.sh",
  "installedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

WAS_INSTALLED=0
if [[ -d "$INSTALL_DIR" ]]; then
  WAS_INSTALLED=1
  # Re-running the installer IS an upgrade path, so it snapshots agent state
  # first like `autonomos upgrade` does (ADR-105) — via the EXISTING install's
  # own CLI, which knows its config dir. A bundle from before snapshots
  # existed lacks the command: say so plainly rather than skipping silently.
  if [[ -x "$INSTALL_PREFIX/bin/autonomos" ]] && "$INSTALL_PREFIX/bin/autonomos" snapshots create >/dev/null 2>&1; then
    echo "[install] ✓ Saved a snapshot of agent state (autonomos snapshots list)"
  else
    echo "[install] ⚠️  No snapshot of agent state was taken (the installed version predates snapshots)." >&2
  fi
  rm -rf "$INSTALL_DIR.previous"
  mv "$INSTALL_DIR" "$INSTALL_DIR.previous"
fi
# If this mv fails after the live dir was renamed away, nothing is at the
# live path and the wrapper is dead — restore the displaced install rather
# than exiting with only mv's terse error.
if ! mv "$STAGE_DIR" "$INSTALL_DIR"; then
  echo "Error: could not move the new bundle into place." >&2
  if [[ "$WAS_INSTALLED" == "1" ]]; then
    if mv "$INSTALL_DIR.previous" "$INSTALL_DIR" 2>/dev/null; then
      echo "  The previous install was restored and is still usable." >&2
    else
      echo "  Restore the previous install manually: mv $INSTALL_DIR.previous $INSTALL_DIR" >&2
    fi
  fi
  exit 1
fi
echo "[install] ✓ Installed to $INSTALL_DIR"
[[ "$WAS_INSTALLED" == "1" ]] && echo "[install]   (previous version kept at $INSTALL_DIR.previous — 'autonomos rollback' swaps back)"

# ── wrapper ───────────────────────────────────────────────────────────────
BIN_DIR="$INSTALL_PREFIX/bin"
WRAPPER="$BIN_DIR/autonomos"
mkdir -p "$BIN_DIR"
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
# Auto-generated by autonomOS install.sh.
exec node "$INSTALL_DIR/index.js" "\$@"
EOF
chmod +x "$WRAPPER"
echo "[install] ✓ Wrote wrapper at $WRAPPER"

# ── PATH hint ─────────────────────────────────────────────────────────────
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    cat <<EOF

⚠️  $BIN_DIR is not on your PATH.
   Add this to your shell rc (~/.zshrc, ~/.bashrc, etc.):

     export PATH="$BIN_DIR:\$PATH"

EOF
    ;;
esac

# ── pm2 migration (if applicable) ─────────────────────────────────────────
# Existing users who installed via `make prod` typically have pm2 at one of:
#   $HOME/.bun/bin/pm2     (bun add -g pm2 — the existing Makefile install path)
#   $HOME/.local/bin/pm2
#   /usr/local/bin/pm2
#   /opt/homebrew/bin/pm2
# Walk all of them; default PATH alone misses bun-installed pm2 in
# non-interactive shells like `curl install.sh | bash`.
find_pm2() {
  if command -v pm2 >/dev/null 2>&1; then echo "pm2"; return 0; fi
  for p in "$HOME/.bun/bin/pm2" "$HOME/.local/bin/pm2" "$HOME/.volta/bin/pm2" \
           "/usr/local/bin/pm2" "/opt/homebrew/bin/pm2"; do
    [[ -x "$p" ]] && { echo "$p"; return 0; }
  done
  return 1
}

PM2_BIN="$(find_pm2 || true)"
PM2_MANAGED=0
if [[ -n "$PM2_BIN" ]] \
  && "$PM2_BIN" jlist 2>/dev/null | grep -q '"name":"autonomos"'; then
  PM2_MANAGED=1
fi

# Open the dashboard after install on an interactive terminal. The post-install
# step also no-ops the browser on headless boxes (no DISPLAY), so this is safe to
# pass on a server too. Opt out with AUTONOMOS_NO_OPEN=1.
OPEN_FLAG=""
if [[ -t 1 && "${AUTONOMOS_NO_OPEN:-0}" != "1" ]]; then OPEN_FLAG="--open"; fi

# A service file from a prior install means this run is an UPGRADE — restart
# the supervised daemon into the freshly swapped bundle instead of re-running
# install-service (which would refuse on the live daemon). This is what makes
# re-running the curl|bash one-liner a supported upgrade path.
SERVICE_INSTALLED=0
case "$(uname -s)" in
  Darwin) [[ -f "$HOME/Library/LaunchAgents/com.autonomos.daemon.plist" ]] && SERVICE_INSTALLED=1 ;;
  Linux)  [[ -f "$HOME/.config/systemd/user/autonomos.service" ]] && SERVICE_INSTALLED=1 ;;
esac

# Capture the install-service exit code (`|| RC=$?` keeps `set -e` from aborting
# here). Exit 3 = activated but the daemon isn't responding yet — we report that
# honestly rather than printing a "URL shown above" banner over a down daemon.
RC=0
if [[ "${SKIP_INSTALL_SERVICE:-0}" != "1" ]]; then
  if [[ "$PM2_MANAGED" == "1" ]]; then
    echo "[install] Detected existing pm2-managed autonomos. Migrating..."
    "$WRAPPER" migrate-from-pm2 $OPEN_FLAG || RC=$?
    [[ "$RC" == "0" ]] && echo "[install] ✓ Migration complete."
  elif [[ "$SERVICE_INSTALLED" == "1" ]]; then
    # Re-RENDER the service file, don't just restart: unit-template changes
    # (e.g. systemd StartLimitIntervalSec=0) only reach existing installs
    # through a rewrite, and this re-run path is the upgrade story. --force
    # skips the running-daemon refusal and its activation step cycles the
    # daemon onto the new bundle (launchd unload/load; systemd daemon-reload
    # + enable + an explicit restart — restart, not `--now`, because start
    # on an already-active unit is a no-op that would leave the old process
    # serving). A custom --port/--host baked into the existing file must
    # survive the rewrite — a plain re-render would silently reset them.
    case "$(uname -s)" in
      Darwin) SERVICE_FILE="$HOME/Library/LaunchAgents/com.autonomos.daemon.plist" ;;
      *)      SERVICE_FILE="$HOME/.config/systemd/user/autonomos.service" ;;
    esac
    KEEP_FLAGS=()
    KEPT_PORT=$(grep -oE -- '--port=[0-9]+' "$SERVICE_FILE" | head -1 || true)
    KEPT_HOST=$(grep -oE -- '--host=[^ <"]+' "$SERVICE_FILE" | head -1 || true)
    # `tailscale serve` support (--trust-proxy) was removed (ADR-158). A
    # service file that still carries it is re-rendered WITHOUT it, and said
    # so: the server would refuse to start with it.
    if grep -q -- '--trust-proxy' "$SERVICE_FILE"; then
      TS_PORT="${KEPT_PORT#--port=}"
      TS_PORT="${TS_PORT:-3000}"
      SERVE_RC=0
      serve_forwards_port "$TS_PORT" || SERVE_RC=$?
      if [[ "$SERVE_RC" != "1" ]]; then
        # Re-rendering without the flag while serve still forwards (or may,
        # once tailscaled is back) would make every tailnet visitor "this
        # machine". Stop and let the operator choose.
        if [[ "$SERVE_RC" == "2" ]]; then
          WHY="tailscale serve's status couldn't be read (is tailscaled running?), so it may still forward to port $TS_PORT"
        else
          WHY="tailscale serve still forwards to port $TS_PORT"
        fi
        echo "[install] ✖ Not updating the service: it ran behind tailscale serve (--trust-proxy), which autonomOS no longer supports (ADR-158), and $WHY." >&2
        echo "[install]   The current version keeps running until its next restart; after that it refuses to start (--trust-proxy was removed) until you switch. To switch to the supported setup, run:" >&2
        echo "[install]     tailscale serve reset" >&2
        echo "[install]     autonomos install-service --force --port=$TS_PORT --host=127.0.0.1,\$(tailscale ip -4)" >&2
        echo "[install]   then re-run this installer." >&2
        exit 1
      fi
      echo "[install] Dropping --trust-proxy from the service: tailscale serve support was removed (ADR-158), and serve isn't forwarding to port $TS_PORT. Reach autonomOS with --host=127.0.0.1,\$(tailscale ip -4)."
    fi
    [[ -n "$KEPT_PORT" ]] && KEEP_FLAGS+=("$KEPT_PORT")
    [[ -n "$KEPT_HOST" ]] && KEEP_FLAGS+=("$KEPT_HOST")
    echo "[install] Existing service detected. Re-rendering service + restarting into the new bundle..."
    "$WRAPPER" install-service --force ${KEEP_FLAGS[@]+"${KEEP_FLAGS[@]}"} || RC=$?
    if [[ "$RC" == "0" ]]; then
      HEALTHY=0
      for _ in $(seq 1 15); do
        if "$WRAPPER" status >/dev/null 2>&1; then HEALTHY=1; break; fi
        sleep 1
      done
      if [[ "$HEALTHY" == "1" ]]; then
        echo "[install] ✓ Daemon restarted on the new version."
      else
        echo "[install] ⚠️  Daemon not responding after restart — check 'autonomos status' / 'autonomos logs'." >&2
        RC=3
      fi
    fi
  else
    echo "[install] Running 'autonomos install-service'..."
    "$WRAPPER" install-service $OPEN_FLAG || RC=$?
  fi
fi

echo ""
if [[ "${SKIP_INSTALL_SERVICE:-0}" == "1" ]]; then
  echo "✓ autonomOS installed."
  echo "  Binary:  $WRAPPER"
  echo "  Bundle:  $INSTALL_DIR"
  echo "  Start it: autonomos install-service   (then: autonomos status)"
elif [[ "$RC" == "0" ]]; then
  echo "✓ autonomOS installed and running."
  echo "  Binary:  $WRAPPER"
  echo "  The dashboard URL + sign-in link are shown above."
  echo "  Manage:  autonomos status · autonomos logs -f · autonomos restart"
else
  echo "⚠️  autonomOS installed, but the daemon isn't responding yet."
  echo "  Binary:  $WRAPPER"
  echo "  Check:   autonomos status   and   autonomos logs"
  exit "$RC"
fi
