import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The run that holds the machine-wide test slot must END: a pre-push gate's
 * test runner once idled 48 min at 0% CPU (a test file finished but leaked a
 * live handle) while holding the slot, freezing every agent's push.
 *   - scripts/run-bounded.sh: a whole-run wall-clock bound that stops the
 *     run's entire process group and names the test files still running.
 *   - `make check` runs node --test with --test-force-exit, so a leaked
 *     handle can't keep a finished run alive in the first place.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const BOUNDED = join(HERE, "run-bounded.sh");
const TSX = join(ROOT, "packages/server/node_modules/.bin/tsx");

type Run = { code: number | null; out: string; ms: number };

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<Run>((resolve) => {
    const t0 = Date.now();
    // The outer test runner's NODE_TEST_CONTEXT would make an inner
    // `node --test` act as its child instead of running the files.
    const { NODE_TEST_CONTEXT: _c, ...clean } = env;
    const child = spawn(cmd, args, { env: clean, detached: true });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      out += d;
    });
    const backstop = setTimeout(() => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    }, 30_000);
    child.on("error", (e) => {
      clearTimeout(backstop);
      resolve({ code: -1, out: String(e), ms: Date.now() - t0 });
    });
    child.on("close", (code) => {
      clearTimeout(backstop);
      resolve({ code, out, ms: Date.now() - t0 });
    });
  });
}

/** Poll `cond` until true or `ms` elapse (event-driven waits, no fixed sleeps). */
async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

const alive = (marker: string) => {
  try {
    execFileSync("pgrep", ["-f", marker], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

describe("scripts/run-bounded.sh", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "run-bounded-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("passes output and exit code through when the run ends in time", async () => {
    const r = await run("bash", [BOUNDED, "10", "bash", "-c", "echo hi; exit 3"]);
    assert.equal(r.code, 3);
    assert.match(r.out, /hi/);
    assert.doesNotMatch(r.out, /run-bounded/);
  });

  it("a watchdog stopped before its first sleep exits cleanly (#589)", async () => {
    // The watchdog's TERM trap reads $sleeper under `set -u`. On CI the run
    // ended before the first `sleeper=$!` and the trap printed "sleeper:
    // unbound variable" into the caller's output. FORCED, not timed: with a
    // bound of 0 the count loop never runs, so $sleeper is never set; the
    // watchdog fires at once and sits in its 10s grace sleep, and the
    // runner's TERM to it is held until that sleep ends. So the trap always
    // runs in exactly the never-set state.
    const r = await run("bash", [BOUNDED, "0", "sleep", "30"]);
    assert.equal(r.code, 124, r.out);
    assert.match(r.out, /run exceeded 0s/, "precondition: the watchdog fired");
    assert.doesNotMatch(r.out, /unbound variable/);
  });

  it("releases the caller's output the moment the run ends (not at the bound)", async () => {
    // A watchdog sleep left alive held stdout open for the whole bound, so a
    // reader (lefthook) would have waited 25 min after every gate.
    const r = await run("bash", [BOUNDED, "60", "bash", "-c", "echo quick"]);
    assert.equal(r.code, 0);
    assert.ok(r.ms < 5_000, `output stayed open ${r.ms}ms`);
  });

  it("a gate that is itself killed releases the caller's output at once", async () => {
    // The gate aborted (lefthook, Ctrl-C, a parent timeout): its command group
    // must stop, and the watchdog's sleep must not survive holding the output
    // open for the whole bound (60s here). Event-driven, not a fixed window:
    // signal only once the command is OBSERVED running (the trap is armed
    // before the command starts), then wait for the outcome.
    const marker = `aborted-${process.pid}-${Date.now()}`;
    // Readiness comes from the COMMAND itself (it writes this file once it
    // runs). The marker also sits in the bash wrapper's argv, so "a process
    // matching the marker exists" is true before the wrapper has armed its
    // trap; only the command's own write proves the trap is armed.
    const ready = join(dir, `${marker}.ready`);
    const child = spawn(
      "bash",
      [
        BOUNDED,
        "60",
        "node",
        "-e",
        "require('node:fs').writeFileSync(process.argv[1], ''); setInterval(() => {}, 1000)",
        ready,
        marker,
      ],
      { detached: true },
    );
    child.stdout.on("data", () => {});
    child.stderr.on("data", () => {});
    const closed = new Promise<number | null>((res) => child.on("close", res));
    assert.ok(await until(() => existsSync(ready), 15_000), "command never started");

    const signalledAt = Date.now();
    if (child.pid) process.kill(child.pid, "SIGTERM"); // the runner only
    const code = await closed;
    // Generous vs scheduling noise, tiny vs the 60s a leaked sleep would hold.
    const heldMs = Date.now() - signalledAt;
    assert.ok(heldMs < 5_000, `output stayed open ${heldMs}ms after the signal`);
    assert.equal(code, 143, "the trap ran (not a bare death)");
    // Match the COMMAND (argv starts with node), not the wrapper.
    assert.ok(
      await until(() => !alive(`^node .*${marker}`), 5_000),
      "the command's group was stopped too",
    );
  });

  it("a runner killed with SIGKILL (no trap) still takes its command down", async () => {
    // A crash, or a parent killing the gate's whole process group: the trap
    // can't run, and the command lives in ITS OWN group (set -m), so without
    // the parent-death watcher it kept running, holding the lock's fd, with
    // no watchdog left to bound it.
    const marker = `orphan-${process.pid}-${Date.now()}`;
    const ready = join(dir, `${marker}.ready`);
    const child = spawn(
      "bash",
      [
        BOUNDED,
        "600",
        "node",
        "-e",
        "require('node:fs').writeFileSync(process.argv[1], ''); setInterval(() => {}, 1000)",
        ready,
        marker,
      ],
      { detached: true, stdio: "ignore" },
    );
    assert.ok(await until(() => existsSync(ready), 15_000), "command never started");
    if (child.pid) process.kill(child.pid, "SIGKILL"); // the runner only, no trap
    assert.ok(
      await until(() => !alive(`^node .*${marker}`), 10_000),
      "the command outlived its killed runner",
    );
    // …and nothing of the runner either: its bound watchdog (a subshell that
    // carries the runner's command line) must not sleep out the whole bound.
    assert.ok(
      await until(() => !alive(`run-bounded\\.sh 600 .*${marker}`), 10_000),
      "the runner's watchdog outlived it",
    );
  });

  it("processes the command leaves running are swept when it exits", async () => {
    // A test that leaked a live process (a server, a timer) used to keep it
    // alive after the run, holding the lock's fd and the caller's output. The
    // parent-death watcher ends it within a second of the runner exiting.
    const marker = `leaked-${process.pid}-${Date.now()}`;
    const r = await run("bash", [
      BOUNDED,
      "60",
      "bash",
      "-c",
      `node -e "setInterval(() => {}, 1000)" ${marker} & echo started`,
    ]);
    assert.equal(r.code, 0, r.out);
    assert.ok(r.ms < 10_000, `output held ${r.ms}ms by the leaked process`);
    assert.equal(alive(`^node .*${marker}`), false, "the leaked process was swept");
  });

  it("stops the WHOLE process group at the bound, names the stuck test file, exits 124", async () => {
    const marker = `stuck-${process.pid}-${Date.now()}.test.ts`;
    const r = await run("bash", [
      BOUNDED,
      "2",
      "bash",
      "-c",
      `node -e "setInterval(() => {}, 1000)" ${marker} & sleep 600`,
    ]);
    assert.equal(r.code, 124, r.out);
    assert.ok(r.ms < 15_000, `took ${r.ms}ms`);
    assert.match(r.out, /exceeded 2s/);
    assert.match(r.out, new RegExp(marker.replace(/\./g, "\\.")), "names the stuck test");
    assert.match(r.out, /slot is free again/);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(alive(marker), false, "no process of the group survives");
  });
});

describe("make check's node runner survives a leaked handle", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "force-exit-"));
    writeFileSync(
      join(dir, "leak.test.mjs"),
      'import { test } from "node:test";\ntest("passes, then leaks", () => { setInterval(() => {}, 1000); });\n',
    );
    writeFileSync(
      join(dir, "ok.test.mjs"),
      'import { test } from "node:test";\ntest("ok", () => {});\n',
    );
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("make check passes --test-force-exit to node --test", () => {
    const mk = readFileSync(join(ROOT, "Makefile"), "utf8");
    assert.match(mk, /NODE_TEST_FORCE_EXIT := --test-force-exit/);
    const line = mk
      .split("\n")
      .find((l) => l.startsWith("\t") && l.includes("--test ") && l.includes("__tests__"));
    assert.ok(line?.includes("$(NODE_TEST_FORCE_EXIT)"), `runner line: ${line}`);
  });

  it("with it, a run whose test leaked a live handle still exits", async () => {
    // Bounded at 20s so a regression fails here, named, instead of hanging.
    const r = await run("bash", [
      BOUNDED,
      "20",
      TSX,
      "--test",
      "--test-force-exit",
      join(dir, "leak.test.mjs"),
      join(dir, "ok.test.mjs"),
    ]);
    assert.equal(r.code, 0, r.out);
    assert.ok(r.ms < 15_000, `took ${r.ms}ms: ${r.out}`);
  });
});
