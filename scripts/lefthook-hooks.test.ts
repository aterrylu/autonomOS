import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every worktree shares one .git/hooks, and every `bun install` re-runs
 * `lefthook install`. lefthook 2's hook template embeds the ABSOLUTE path of
 * the installing worktree's binary and tries it before any repo-relative
 * lookup, so every worktree ran whichever worktree installed last. If a
 * worktree has no binary at all, the template prints "Can't find lefthook"
 * and exits 0, so the pre-push gate is silently skipped.
 *
 * lefthook.yml's `lefthook: node_modules/.bin/lefthook` adds a branch ahead of
 * both. This test installs the hooks for the REAL lefthook.yml with the REAL
 * binary into a scratch repo, then runs the generated pre-push hook.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LEFTHOOK = join(ROOT, "node_modules/.bin/lefthook");

// A git hook (the pre-push gate) exports GIT_DIR & co.; scratch repos must not inherit them.
const env = { ...process.env };
for (const k of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX", "GIT_COMMON_DIR"]) delete env[k];
delete env.LEFTHOOK_BIN;
delete env.LEFTHOOK;
// Running the hook: no `lefthook` on PATH, since that branch would mask what this
// test is about. (Installing needs the full PATH: the .bin shim is a node script.)
const hookEnv = { ...env, PATH: "/usr/bin:/bin" };

describe("lefthook hooks run the worktree's own binary (shared .git/hooks)", () => {
  let repo: string;
  let hook: string;

  before(() => {
    repo = mkdtempSync(join(tmpdir(), "lefthook-hooks-"));
    execFileSync("git", ["init", "-q"], { cwd: repo, env });
    copyFileSync(join(ROOT, "lefthook.yml"), join(repo, "lefthook.yml"));
    execFileSync(LEFTHOOK, ["install"], { cwd: repo, env, stdio: "pipe" });
    hook = join(repo, ".git/hooks/pre-push");
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it("precondition: the template still embeds the installer's absolute path", () => {
    // What makes the config key necessary. If lefthook stops embedding it, this
    // fails, and the key (and this test) can be reconsidered.
    assert.match(readFileSync(hook, "utf8"), /^\s*elif \/\S+\/lefthook -h/m);
  });

  it("runs ./node_modules/.bin/lefthook, not the binary that installed the hook", () => {
    // The installing binary (ROOT's real lefthook) is alive and embedded: the
    // "another worktree ran bun install last" case. The stub must still win.
    mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
    const stub = join(repo, "node_modules/.bin/lefthook");
    writeFileSync(stub, '#!/bin/sh\necho "OWN-WORKTREE $*"\n');
    chmodSync(stub, 0o755);
    try {
      const r = spawnSync("sh", [hook, "origin", "x"], { cwd: repo, env: hookEnv, input: "", encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^OWN-WORKTREE run pre-push origin x$/m);
    } finally {
      rmSync(join(repo, "node_modules"), { recursive: true, force: true });
    }
  });

  it("installer's worktree deleted + no lefthook here: the push fails instead of exiting 0", () => {
    // wt-sync removed the worktree whose binary the hook names, and this
    // worktree has no node_modules (fresh, never installed).
    const dead = join(repo, ".git/hooks/pre-push-dead-installer");
    const text = readFileSync(hook, "utf8").replace(/\/\S+\/lefthook(?= )/g, "/gone/worktree/node_modules/.bin/lefthook");
    assert.match(text, /\/gone\/worktree\//, "precondition: the absolute path was rewritten");
    writeFileSync(dead, text, { mode: 0o755 });
    const r = spawnSync("sh", [dead, "origin", "x"], { cwd: repo, env: hookEnv, input: "", encoding: "utf8" });
    assert.notEqual(r.status, 0, `the hook skipped the gate silently: ${r.stdout}`);
  });
});
