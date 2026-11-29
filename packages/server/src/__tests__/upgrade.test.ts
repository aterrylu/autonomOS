// performUpgrade / performRollback / compareSemver (ADR-077).
//
// performUpgrade had ZERO tests when it shipped in #170 — network + checksum +
// tar + double-rename with a finally-cleanup is exactly the shape where an
// untested failure can leave a box with no live bundle at all. These tests run
// the REAL flow (real fetch, real tar, real renames) against a local HTTP
// fixture server standing in for the GitHub releases API — nothing is mocked
// below the network edge.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readInstallJson } from "../installInfo.js";
import { bundleManifest } from "../nodeSupport.js";
import { verifyReleaseProvenance } from "../provenance.js";
import {
  compareSemver,
  performRollback,
  performUpgrade,
  type RollbackResult,
  readBundleVersion,
  type UpgradeResult,
} from "../upgrade.js";

const PLATFORM = "darwin-arm64" as const;
const TARBALL_NAME = `autonomos-${PLATFORM}.tar.gz`;
const REPO = "test/autonomos";

/** Assert the error arm and match its message (the ternary narrows the union). */
function assertError(
  result: UpgradeResult | RollbackResult,
  pattern: RegExp,
): void {
  assert.equal(result.status, "error");
  assert.match(result.status === "error" ? result.message : "", pattern);
}

let root: string;
// EVERY started fixture server, not just the latest: a test that starts two
// (e.g. the mid-download-failure case) would otherwise leak the first one,
// and a leaked listener keeps the node:test process alive forever after all
// tests pass — an all-green hang.
let servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "autonomos-upgrade-test-"));
});

afterEach(async () => {
  rmSync(root, { recursive: true, force: true });
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});

/** Build a real bundle tarball whose package.json carries `version`. */
function makeTarball(
  version: string,
  symlinks: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Buffer {
  const stage = join(root, `stage-${version}`);
  mkdirSync(stage, { recursive: true });
  for (const [path, target] of Object.entries(symlinks)) {
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    symlinkSync(target, join(stage, path));
  }
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify({
      name: "@autonomos/server",
      version,
      type: "module",
      ...extra,
    }),
  );
  writeFileSync(join(stage, "index.js"), `// bundle ${version}\n`);
  const out = join(root, `${version}-${TARBALL_NAME}`);
  const tar = spawnSync("tar", ["-czf", out, "-C", stage, "."]);
  if (tar.status !== 0) throw new Error("fixture tar failed");
  return readFileSync(out);
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

type FixtureOptions = {
  /** Corrupt SHA256SUMS so verification must fail. */
  badChecksum?: boolean;
  /** Omit the platform tarball asset from the release. */
  missingTarball?: boolean;
  /** Point asset URLs at a connection-refused port (mid-download failure). */
  brokenDownloads?: boolean;
  /** The version INSIDE every bundle, whatever its tag says (a relabel). */
  bundleVersion?: string;
  /** Symlinks planted in every bundle: relative path → link target. */
  symlinks?: Record<string, string>;
  /** Extra package.json fields in every bundle (e.g. `nodeAccepted`). */
  manifest?: Record<string, unknown>;
};

/**
 * Local stand-in for the GitHub releases API + asset downloads. Serves
 * /repos/:repo/releases/latest, /repos/:repo/releases/tags/:tag, and the
 * asset files themselves. Returns the base URL.
 */
async function startFixtureServer(
  versions: string[],
  opts: FixtureOptions = {},
): Promise<string> {
  const tarballs = new Map(
    versions.map((v) => [
      v,
      makeTarball(opts.bundleVersion ?? v, opts.symlinks, opts.manifest),
    ]),
  );
  const latest = versions[versions.length - 1];

  /** The SHA256SUMS body for a version — a wrong digest when badChecksum. */
  const sumsFor = (version: string): string => {
    const buf = tarballs.get(version);
    if (!buf) return "";
    const digest = opts.badChecksum ? "0".repeat(64) : sha256(buf);
    return `${digest}  ${TARBALL_NAME}\n`;
  };

  const server = createServer((req, res) => {
    const url = req.url ?? "";
    const releaseJson = (version: string): string => {
      // Port 1 is essentially never listening → immediate ECONNREFUSED.
      const base = opts.brokenDownloads
        ? "http://127.0.0.1:1"
        : `http://127.0.0.1:${port()}`;
      return JSON.stringify({
        tag_name: `v${version}`,
        assets: [
          ...(opts.missingTarball
            ? []
            : [
                {
                  name: TARBALL_NAME,
                  browser_download_url: `${base}/dl/${version}/${TARBALL_NAME}`,
                },
              ]),
          {
            name: "SHA256SUMS",
            browser_download_url: `${base}/dl/${version}/SHA256SUMS.txt`,
          },
        ],
      });
    };

    if (url === `/repos/${REPO}/releases/latest` && latest) {
      res.setHeader("content-type", "application/json");
      res.end(releaseJson(latest));
      return;
    }
    const tagMatch = url.match(
      new RegExp(`^/repos/${REPO}/releases/tags/v(.+)$`),
    );
    if (tagMatch?.[1] && tarballs.has(tagMatch[1])) {
      res.setHeader("content-type", "application/json");
      res.end(releaseJson(tagMatch[1]));
      return;
    }
    const dlMatch = url.match(/^\/dl\/([^/]+)\/(.+)$/);
    if (dlMatch?.[1] && dlMatch[2] === TARBALL_NAME) {
      res.end(tarballs.get(dlMatch[1]));
      return;
    }
    if (dlMatch?.[1] && dlMatch[2] === "SHA256SUMS.txt") {
      res.end(sumsFor(dlMatch[1]));
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  const port = (): number => {
    const addr = server.address();
    if (addr && typeof addr === "object") return addr.port;
    throw new Error("fixture server not listening");
  };
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${port()}`;
}

/** Lay down a live "installed" bundle dir at <root>/share/autonomos. */
function installLiveBundle(version: string): string {
  const bundleDir = join(root, "share", "autonomos");
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(
    join(bundleDir, "package.json"),
    JSON.stringify({ name: "@autonomos/server", version, type: "module" }),
  );
  writeFileSync(join(bundleDir, "index.js"), `// bundle ${version}\n`);
  return bundleDir;
}

const baseOpts = (bundleDir: string, apiBase: string) => ({
  bundleDir,
  platform: PLATFORM,
  installInfo: { mode: "bundle" as const, prefix: join(root) },
  releaseRepo: REPO,
  releaseApiBase: apiBase,
  // Deterministic by default; the provenance tests below swap it.
  verifyProvenance: async () => ({ status: "verified" as const }),
});

describe("performUpgrade", () => {
  it("upgrades to the latest release: swap, .previous, marker written", async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");

    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });

    assert.deepEqual(result, {
      status: "upgraded",
      from: "0.5.0",
      to: "0.6.0",
      direction: "upgrade",
      provenance: { status: "verified" },
    });
    assert.equal(readBundleVersion(bundleDir), "0.6.0");
    assert.equal(readBundleVersion(`${bundleDir}.previous`), "0.5.0");
    // The marker travels with the swap — including onto legacy installs that
    // never had one.
    const marker = readInstallJson(bundleDir);
    assert.equal(marker?.mode, "bundle");
    assert.equal(marker?.installedBy, "upgrade");
    assert.equal(existsSync(`${bundleDir}.new`), false);
  });

  it("reports up-to-date on same version without touching the bundle", async () => {
    const apiBase = await startFixtureServer(["0.5.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assert.deepEqual(result, { status: "up-to-date", version: "0.5.0" });
    assert.equal(existsSync(`${bundleDir}.previous`), false);
  });

  it("refuses to silently downgrade an ahead-of-release install", async () => {
    const apiBase = await startFixtureServer(["0.5.0"]);
    const bundleDir = installLiveBundle("0.9.0-dev");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.9.0-dev",
    });
    assert.equal(result.status, "up-to-date");
    assert.equal(readBundleVersion(bundleDir), "0.9.0-dev");
  });

  it("pins to an explicit target, downgrade included, and says so", async () => {
    const apiBase = await startFixtureServer(["0.4.0", "0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      targetVersion: "0.4.0",
    });
    assert.deepEqual(result, {
      status: "upgraded",
      from: "0.5.0",
      to: "0.4.0",
      direction: "downgrade",
      provenance: { status: "verified" },
    });
    assert.equal(readBundleVersion(bundleDir), "0.4.0");
  });

  it("errors on a missing pinned release tag", async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      targetVersion: "3.3.3",
    });
    assertError(result, /No release tagged v3.3.3/);
  });

  it("rejects a checksum mismatch and leaves the live bundle untouched", async () => {
    const apiBase = await startFixtureServer(["0.6.0"], { badChecksum: true });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assertError(result, /Checksum mismatch/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(existsSync(`${bundleDir}.previous`), false);
  });

  it("provenance INVALID: refused after the checksum, the live bundle untouched, nothing extracted", async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    let asked: {
      digest: string;
      version: string;
      repo: string;
      name?: string;
    } | null = null;
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      verifyProvenance: async (o) => {
        asked = {
          digest: o.digest,
          version: o.version,
          repo: o.repo,
          name: o.name,
        };
        return {
          status: "invalid",
          reason: "it was signed by a different workflow or repository",
        };
      },
    });
    assertError(
      result,
      /doesn't match its signed build record, so it wasn't installed/,
    );
    // It checked THIS download (the tarball's sha256), as THIS release,
    // from THIS repo.
    const q = asked as unknown as {
      digest: string;
      version: string;
      repo: string;
      name?: string;
    };
    assert.match(q.digest, /^[0-9a-f]{64}$/);
    // …under THIS asset name, so another platform's genuine build can't pass.
    assert.match(q.name ?? "", /^autonomos-[a-z0-9]+-[a-z0-9]+\.tar\.gz$/);
    assert.equal(q.version, "0.6.0");
    assert.equal(q.repo, REPO);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(existsSync(`${bundleDir}.new`), false);
    assert.equal(existsSync(`${bundleDir}.previous`), false);
  });

  it("a bundle that isn't the version its tag names is refused — even with provenance skipped", async () => {
    // Tag v0.6.0 put on an OLD commit on main: genuinely built, genuinely on
    // main, but it's v0.4.0 code. Installed as "v0.6.0" it would be a
    // downgrade that never updates again.
    const apiBase = await startFixtureServer(["0.6.0"], {
      bundleVersion: "0.4.0",
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      verifyProvenance: async () => ({
        status: "skipped",
        reason: "AUTONOMOS_SKIP_PROVENANCE=1 is set",
      }),
    });
    assertError(
      result,
      /The v0\.6\.0 download contains v0\.4\.0, so it wasn't installed/,
    );
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(existsSync(`${bundleDir}.new`), false);
    assert.equal(existsSync(`${bundleDir}.previous`), false);
  });

  // ADR-164 (#587): a release names the Node versions it runs on, and an
  // upgrade checks them against the Node that will run it BEFORE the swap.
  // The list is the one the real build copies in from install.sh.
  const releaseNodeAccepted = () =>
    bundleManifest(
      { name: "@autonomos/server", version: "0.6.0" },
      readFileSync(
        new URL("../../../../scripts/install.sh", import.meta.url),
        "utf8",
      ),
    ).nodeAccepted;

  for (const node of ["25.4.0", "24.14.1", "23.11.1", "22.22.1", "20.20.2"]) {
    it(`a release that doesn't support the running Node (${node}) is refused before the swap`, async () => {
      const apiBase = await startFixtureServer(["0.6.0"], {
        manifest: { nodeAccepted: releaseNodeAccepted() },
      });
      const bundleDir = installLiveBundle("0.5.0");
      const result = await performUpgrade({
        ...baseOpts(bundleDir, apiBase),
        currentVersion: "0.5.0",
        nodes: [{ version: node }],
      });
      assertError(
        result,
        /^v0\.6\.0 wasn't installed: this release doesn't support Node\.js v/,
      );
      assert.ok(
        "message" in result &&
          result.message.includes(
            `Node.js v${node}. Use an LTS release: 22.22.2+, 24.15+ or 26+. Nothing changed`,
          ),
        JSON.stringify(result),
      );
      assert.equal(
        readBundleVersion(bundleDir),
        "0.5.0",
        "the live bundle changed",
      );
      assert.equal(
        existsSync(`${bundleDir}.new`),
        false,
        "the extracted bundle was left behind",
      );
      assert.equal(existsSync(`${bundleDir}.previous`), false);
    });
  }

  it("a release that supports the running Node installs", async () => {
    const apiBase = await startFixtureServer(["0.6.0"], {
      manifest: { nodeAccepted: releaseNodeAccepted() },
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      nodes: [{ version: "24.15.0" }],
    });
    assert.equal(result.status, "upgraded", JSON.stringify(result));
    assert.equal(readBundleVersion(bundleDir), "0.6.0");
  });

  it("the installed service's Node is checked too, and named when it's the one refused", async () => {
    const apiBase = await startFixtureServer(["0.6.0"], {
      manifest: { nodeAccepted: releaseNodeAccepted() },
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      nodes: [
        { version: "26.3.1" },
        {
          version: "24.10.0",
          who: "the installed service's Node, /opt/old/bin/node",
        },
      ],
    });
    assertError(
      result,
      /doesn't support Node\.js v24\.10\.0 \(the installed service's Node, \/opt\/old\/bin\/node\)/,
    );
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(existsSync(`${bundleDir}.new`), false);
  });

  it("a release built before the list existed isn't checked (its own install.sh checked no more)", async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      nodes: [{ version: "25.4.0" }],
    });
    assert.equal(result.status, "upgraded", JSON.stringify(result));
  });

  it('an empty Node list is refused, not read as "accepts nothing, so skip"', async () => {
    const apiBase = await startFixtureServer(["0.6.0"], {
      manifest: { nodeAccepted: [] },
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      nodes: [{ version: "26.3.1" }],
    });
    assertError(
      result,
      /list of supported Node versions can't be read \(the accepted Node list is empty\)/,
    );
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("a release whose Node list can't be read is refused, not guessed", async () => {
    const apiBase = await startFixtureServer(["0.6.0"], {
      manifest: { nodeAccepted: "22.22.2 24.15.0" },
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      nodes: [{ version: "26.3.1" }],
    });
    assertError(result, /list of supported Node versions can't be read/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(existsSync(`${bundleDir}.new`), false);
  });

  // tar refuses `..` members and writing through a link, but a link on its
  // own extracts with exit 0 — and once swapped in, the bundle would reach
  // outside itself. Refused before the swap; in-bundle links still install.
  for (const [name, symlinks] of [
    ["an absolute link (/etc)", { "data/etc": "/etc" }],
    ["a relative link out of the bundle", { up: "../../.." }],
    ["an outward link nested deep", { "a/b/c/out": "../../../../x" }],
    // nox's chain (#523): every link's STRING resolves inside the bundle.
    [
      "a chain of individually-inside links (self → ., up → self/..)",
      {
        "lib/self": ".",
        up: "lib/self/../..",
      },
    ],
    ["a dangling link", { gone: "nope/missing" }],
    ["a link loop", { loopA: "loopB", loopB: "loopA" }],
  ] as const) {
    it(`a bundle with ${name} is refused, the live bundle untouched`, async () => {
      const apiBase = await startFixtureServer(["0.6.0"], { symlinks });
      const bundleDir = installLiveBundle("0.5.0");
      const result = await performUpgrade({
        ...baseOpts(bundleDir, apiBase),
        currentVersion: "0.5.0",
      });
      assertError(result, /contains a link that points outside the bundle/);
      assert.equal(readBundleVersion(bundleDir), "0.5.0");
      assert.equal(existsSync(`${bundleDir}.new`), false);
      assert.equal(existsSync(`${bundleDir}.previous`), false);
    });
  }

  it("an ABSOLUTE link is refused even when it names a path inside the extracted dir", async () => {
    // It resolves inside `.new` at check time, but the dir is renamed into
    // place afterwards: the link would dangle, or follow whatever replaces it.
    const bundleDir = installLiveBundle("0.5.0");
    const apiBase = await startFixtureServer(["0.6.0"], {
      symlinks: { entry: `${bundleDir}.new/index.js` },
    });
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assertError(result, /contains a link that points outside the bundle/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("a link into a SIBLING whose name merely extends the bundle's is refused", async () => {
    // `<bundle>.new-sibling` starts with `<bundle>.new` as a string; only a
    // separator-aware prefix test tells it apart from inside.
    const bundleDir = installLiveBundle("0.5.0");
    const sibling = `${bundleDir}.new-sibling`;
    mkdirSync(sibling, { recursive: true });
    assert.ok(
      existsSync(sibling),
      "precondition: the sibling exists (else it's 'dangling')",
    );
    const apiBase = await startFixtureServer(["0.6.0"], {
      symlinks: { sib: `../${basename(sibling)}` },
    });
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assertError(result, /contains a link that points outside the bundle/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("a link that leaves the bundle and comes back in by its OWN name is refused (it would dangle after the rename)", async () => {
    // nox (#523): resolves inside `.new` at check time, but `.new` is renamed
    // into place, so `../<bundle>.new/…` then points at nothing (or anything).
    const bundleDir = installLiveBundle("0.5.0");
    const apiBase = await startFixtureServer(["0.6.0"], {
      symlinks: { back: `../${basename(bundleDir)}.new/index.js` },
    });
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assertError(result, /contains a link that points outside the bundle/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("the same climb hidden behind an in-bundle link (`self → .`, then `self/..`) is refused", async () => {
    // nox (#535): lexically `self/../<bundle>.new` never leaves the bundle,
    // but the kernel resolves `self/..` to the bundle's PARENT.
    const bundleDir = installLiveBundle("0.5.0");
    const apiBase = await startFixtureServer(["0.6.0"], {
      symlinks: {
        self: ".",
        back: `self/../${basename(bundleDir)}.new/index.js`,
      },
    });
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assertError(result, /contains a link that points outside the bundle/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("in-bundle links still install (a release may legitimately ship one)", async () => {
    const apiBase = await startFixtureServer(["0.6.0"], {
      symlinks: { "bin/autonomos": "../index.js", "lib/self": "." },
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assert.equal(result.status, "upgraded", JSON.stringify(result));
    assert.equal(readBundleVersion(bundleDir), "0.6.0");
  });

  it("provenance MISSING: the update is POSTPONED — nothing extracted, nothing changed (ADR-126 D)", async () => {
    // Can't confirm the build → wait, don't install: an off-main tag carries
    // a genuine certificate, so "GitHub unreachable" must not let it in.
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const seen: string[] = [];
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      verifyProvenance: async () => ({
        status: "missing",
        reason: "couldn't reach GitHub's attestation service",
      }),
      onProvenance: (r) => seen.push(r.status),
    });
    assertError(
      result,
      /The v0\.6\.0 update was postponed: its signed build record couldn't be confirmed \(couldn't reach GitHub's attestation service\)\. Nothing changed\./,
    );
    assertError(result, /try again later/);
    assertError(result, /AUTONOMOS_SKIP_PROVENANCE=1 autonomos upgrade/);
    assert.deepEqual((result as { postponed?: unknown }).postponed, {
      lasting: false,
      reason: "couldn't reach GitHub's attestation service",
    });
    // Only an update that proceeds is reported as checked.
    assert.deepEqual(seen, []);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(existsSync(`${bundleDir}.new`), false);
    assert.equal(existsSync(`${bundleDir}.previous`), false);
  });

  it("provenance SKIPPED by the operator: installs, and reports it", async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const seen: string[] = [];
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      verifyProvenance: async () => ({
        status: "skipped",
        reason: "AUTONOMOS_SKIP_PROVENANCE=1 is set",
      }),
      onProvenance: (r) => seen.push(r.status),
    });
    assert.equal(result.status, "upgraded");
    assert.deepEqual(seen, ["skipped"]);
    assert.equal(readBundleVersion(bundleDir), "0.6.0");
  });

  it("the REAL verifier against a release with no attestation → not applied, says retrying won't help", async () => {
    // The fixture API has no /attestations route (404 = none published).
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const { verifyProvenance: _stub, ...opts } = baseOpts(bundleDir, apiBase);
    const result = await performUpgrade({
      ...opts,
      currentVersion: "0.5.0",
      verifyProvenance: (o) => verifyReleaseProvenance({ ...o, env: {} }),
    });
    // No record EXISTS: retrying can't help, so don't say "try again later" —
    // say so, and name the override (nox, #445).
    assertError(
      result,
      /The v0\.6\.0 update wasn't applied: .*no signed build record was found.*retrying won't change that\. Nothing changed\./,
    );
    assertError(result, /If you trust this release, install it anyway/);
    assertError(result, /AUTONOMOS_SKIP_PROVENANCE=1 autonomos upgrade/);
    assert.doesNotMatch(
      (result as { message: string }).message,
      /try again later/,
    );
    assert.deepEqual((result as { postponed?: unknown }).postponed, {
      lasting: true,
      reason: "no signed build record was found for this download",
    });
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("errors when the release lacks the platform tarball", async () => {
    const apiBase = await startFixtureServer(["0.6.0"], {
      missingTarball: true,
    });
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    assertError(result, /missing autonomos-darwin-arm64/);
  });

  it('refuses when the current version is "unknown" (corrupt install)', async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "unknown",
    });
    assertError(result, /Cannot determine the installed version/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });

  it("returns an error result (not a throw) when an asset download fails", async () => {
    // Release metadata resolves but the tarball URL 404s: downloadTo throws,
    // and that throw must be converted to the UpgradeResult contract — a raw
    // throw reaches the CLI as a stack trace and the REST route as a bare
    // 500. The live bundle stays untouched.
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    const result = await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
      // Fixture serves downloads under /dl/<version>/… — a bogus platform
      // name in the URL is the easiest honest 404.
      platform: "linux-arm64",
    });
    assertError(result, /missing autonomos-linux-arm64/);

    // Now a genuine mid-download failure: metadata resolves but the asset
    // URLs point at a connection-refused port. downloadTo's fetch rejects —
    // that throw must become an error result, and the live bundle must be
    // untouched.
    const apiBase2 = await startFixtureServer(["0.7.0"], {
      brokenDownloads: true,
    });
    const result2 = await performUpgrade({
      ...baseOpts(bundleDir, apiBase2),
      currentVersion: "0.5.0",
    });
    assertError(result2, /Upgrade failed/);
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
  });
});

describe("performRollback", () => {
  it("swaps live and .previous symmetrically", async () => {
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });

    const back = performRollback(bundleDir);
    assert.deepEqual(back, {
      status: "rolled-back",
      from: "0.6.0",
      to: "0.5.0",
    });
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    assert.equal(readBundleVersion(`${bundleDir}.previous`), "0.6.0");

    const forward = performRollback(bundleDir);
    assert.deepEqual(forward, {
      status: "rolled-back",
      from: "0.5.0",
      to: "0.6.0",
    });
    assert.equal(readBundleVersion(bundleDir), "0.6.0");
  });

  it("errors when there is no .previous", () => {
    const bundleDir = installLiveBundle("0.5.0");
    const result = performRollback(bundleDir);
    assertError(result, /No previous version/);
  });

  it("heals a rollback that crashed after displacing the live dir", async () => {
    // Simulate a crash between rename #1 and #2: live sits at .rollback-tmp,
    // the live path is empty, .previous still holds the target. A re-run must
    // NOT delete the displaced copy (it's one of the two bundles this
    // function exists to preserve) — it should finish the interrupted swap.
    const apiBase = await startFixtureServer(["0.6.0"]);
    const bundleDir = installLiveBundle("0.5.0");
    await performUpgrade({
      ...baseOpts(bundleDir, apiBase),
      currentVersion: "0.5.0",
    });
    // live=0.6.0, previous=0.5.0 → crash mid-rollback:
    renameSync(bundleDir, `${bundleDir}.rollback-tmp`);

    const result = performRollback(bundleDir);
    assert.equal(result.status, "rolled-back");
    assert.equal(readBundleVersion(bundleDir), "0.5.0");
    // The displaced 0.6.0 copy survives as the new .previous.
    assert.equal(readBundleVersion(`${bundleDir}.previous`), "0.6.0");
    assert.equal(existsSync(`${bundleDir}.rollback-tmp`), false);
  });
});

describe("compareSemver", () => {
  const cases: Array<[string, string, -1 | 0 | 1]> = [
    ["0.5.0", "0.5.0", 0],
    ["0.5.1", "0.5.0", 1],
    ["0.5.0", "0.5.1", -1],
    ["1.0.0", "0.9.9", 1],
    ["0.5.0", "0.5.0-beta.1", 0], // pre-release suffixes ignored by design
    ["0.10.0", "0.9.0", 1], // numeric, not lexicographic
    ["0.5", "0.5.0", 0],
  ];
  for (const [a, b, expected] of cases) {
    it(`compare(${a}, ${b}) === ${expected}`, () => {
      assert.equal(compareSemver(a, b), expected);
    });
  }
});
