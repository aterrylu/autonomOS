// Which Node the installed service runs on (service-node.ts, ADR-164 #587):
// `autonomos upgrade` from a shell must check the node the RESTARTED SERVICE
// will use, not only the shell's. Real rendered units, a fake runner: no
// supervisor, no real node.

import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { InstalledService } from "../lib/service-control.js";
import { nodesToCheck, serviceNode } from "../lib/service-node.js";
import {
  renderLaunchAgentPlist,
  renderSystemdUserUnit,
} from "../lib/service-templates.js";
import type { RunResult } from "../lib/shell.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "svc-node-"));
  dirs.push(d);
  return d;
}

function unit(
  platform: "darwin" | "linux",
  programArgs: string[],
  path: string,
): InstalledService {
  const params = {
    programArgs,
    logDir: "/home/u/.autonomos/logs",
    home: "/home/u",
    path,
  };
  const serviceFile = join(
    tmp(),
    platform === "darwin" ? "com.autonomos.daemon.plist" : "autonomos.service",
  );
  writeFileSync(
    serviceFile,
    platform === "darwin"
      ? renderLaunchAgentPlist(params)
      : renderSystemdUserUnit(params),
  );
  return { platform, serviceFile, uid: 501 };
}

function fakeRun(stdout: string, ok = true) {
  const calls: string[][] = [];
  const runCmd = (cmd: string, args: readonly string[]): RunResult => {
    calls.push([cmd, ...args]);
    return { ok, stdout, stderr: ok ? "" : "boom", exitCode: ok ? 0 : 1 };
  };
  return { calls, runCmd };
}

describe("serviceNode", () => {
  it("no installed service → null (the shell's node is the one that runs it)", () => {
    assert.equal(serviceNode(null), null);
  });

  for (const platform of ["darwin", "linux"] as const) {
    it(`${platform}: the node install-service recorded as the program runs the check`, () => {
      const svc = unit(
        platform,
        ["/opt/old/bin/node", "/home/u/share/autonomos/index.js", "start"],
        "/usr/bin:/bin",
      );
      const { calls, runCmd } = fakeRun("24.10.0\n");
      assert.deepEqual(serviceNode(svc, runCmd), {
        kind: "found",
        path: "/opt/old/bin/node",
        version: "24.10.0",
      });
      assert.deepEqual(calls, [
        ["/opt/old/bin/node", "-p", "process.versions.node"],
      ]);
    });
  }

  it("the recorded interpreter is used whatever it's named (nodejs, node22)", () => {
    for (const exe of ["/usr/bin/nodejs", "/opt/n/bin/node22"]) {
      const svc = unit(
        "linux",
        [exe, "/home/u/share/autonomos/index.js", "start", "--port=3100"],
        "/usr/bin",
      );
      const { calls, runCmd } = fakeRun("22.22.2\n");
      assert.deepEqual(serviceNode(svc, runCmd), {
        kind: "found",
        path: exe,
        version: "22.22.2",
      });
      assert.equal(calls[0][0], exe);
    }
  });

  it("a wrapper program: the node on the unit's baked PATH, not the shell's", () => {
    const bin = tmp();
    mkdirSync(join(bin, "nodebin"));
    const node = join(bin, "nodebin", "node");
    writeFileSync(node, "#!/bin/sh\n");
    chmodSync(node, 0o755);
    const svc = unit(
      "darwin",
      ["/home/u/.autonomos-bin/autonomos", "start"],
      `${join(bin, "missing")}:${join(bin, "nodebin")}`,
    );
    const { calls, runCmd } = fakeRun("26.3.1\n");
    assert.deepEqual(serviceNode(svc, runCmd), {
      kind: "found",
      path: node,
      version: "26.3.1",
    });
    assert.equal(calls[0][0], node);
  });

  it("a node that won't run, or prints no version, is UNKNOWN, never a version", () => {
    const svc = unit(
      "linux",
      ["/opt/node/bin/node", "x.js", "start"],
      "/usr/bin",
    );
    assert.equal(serviceNode(svc, fakeRun("", false).runCmd)?.kind, "unknown");
    assert.equal(
      serviceNode(svc, fakeRun("warning: shim\n").runCmd)?.kind,
      "unknown",
    );
  });

  it("no node on a wrapper unit's PATH, or an unparseable unit, is UNKNOWN", () => {
    const empty = tmp();
    const wrapper = unit(
      "darwin",
      ["/home/u/.autonomos-bin/autonomos", "start"],
      empty,
    );
    assert.match(
      String(
        (serviceNode(wrapper, fakeRun("26.0.0").runCmd) as { reason: string })
          .reason,
      ),
      /no node on the service's PATH/,
    );
    const broken = unit("linux", ["/opt/node/bin/node"], "/usr/bin");
    writeFileSync(broken.serviceFile, "not a unit\n");
    assert.equal(
      serviceNode(broken, fakeRun("26.0.0").runCmd)?.kind,
      "unknown",
    );
  });

  it("nodesToCheck: the service's node joins the check when it differs, and is named", () => {
    const warned: string[] = [];
    const warn = (m: string) => warned.push(m);
    assert.deepEqual(nodesToCheck(null, "26.3.1", warn), [
      { version: "26.3.1" },
    ]);
    assert.deepEqual(
      nodesToCheck(
        { kind: "found", path: "/n/node", version: "26.3.1" },
        "26.3.1",
        warn,
      ),
      [{ version: "26.3.1" }],
    );
    assert.deepEqual(
      nodesToCheck(
        { kind: "found", path: "/opt/old/bin/node", version: "24.10.0" },
        "26.3.1",
        warn,
      ),
      [
        { version: "26.3.1" },
        {
          version: "24.10.0",
          who: "the installed service's Node, /opt/old/bin/node",
        },
      ],
    );
    assert.deepEqual(warned, []);
    assert.deepEqual(
      nodesToCheck(
        { kind: "unknown", reason: "can't parse x" },
        "26.3.1",
        warn,
      ),
      [{ version: "26.3.1" }],
    );
    assert.match(
      warned[0] ?? "",
      /couldn't tell which Node the installed service runs on \(can't parse x\)/,
    );
  });
});
