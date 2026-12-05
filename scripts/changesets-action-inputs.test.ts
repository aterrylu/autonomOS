import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * changesets/action IGNORES an input or output it doesn't know; it never
 * rejects one. Its v2 renamed all of them (version -> version-script, commit ->
 * commit-message, title -> pr-title, env GITHUB_TOKEN -> github-token,
 * outputs.hasChangesets -> outputs.has-changesets), so a Dependabot bump that
 * changed only the `uses:` SHA (#529) silently broke the release pipeline:
 * sync-changelog stopped running, the Version PR was opened by github.token
 * (its required CI never starts), and the Tag release step never fired.
 *
 * KNOWN is copied from action.yml at the pinned SHA. When the action's major
 * changes, this fails until someone re-reads action.yml and updates it.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION_YML = readFileSync(
  join(ROOT, ".github/workflows/version.yml"),
  "utf8",
);

const KNOWN = {
  major: 2,
  // action.yml @ ae32849d5ba541f9ae29e40e22a623bc13562f51 (v2.1.2)
  inputs: [
    "github-token",
    "publish-script",
    "version-script",
    "commit-message",
    "pr-title",
    "pr-draft",
    "pr-base-branch",
    "create-github-releases",
    "push-git-tags",
    "push-with-git-cli",
    "cwd",
  ],
  outputs: ["published", "published-packages", "has-changesets", "pr-number"],
  // v2 refuses to run against an older CLI.
  cliMajor: 3,
};

/** The changesets/action step: from its `- name:`/`- uses:` line to the next step. */
function changesetsStep(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /uses:\s*changesets\/action@/.test(l));
  assert.ok(at !== -1, "version.yml has no changesets/action step");
  let start = at;
  while (start > 0 && !/^\s*- /.test(lines[start])) start--;
  const indent = /^(\s*)- /.exec(lines[start])?.[1].length ?? 0;
  let end = start + 1;
  while (
    end < lines.length &&
    !(new RegExp(`^ {${indent}}- `).test(lines[end]) || /^\S/.test(lines[end]))
  )
    end++;
  return lines.slice(start, end).join("\n");
}

/** Keys directly under the step's `with:` block. */
function withKeys(step: string): string[] {
  const lines = step.split("\n");
  const w = lines.findIndex((l) => /^\s*with:\s*$/.test(l));
  if (w === -1) return [];
  const indent = (/^(\s*)/.exec(lines[w])?.[1].length ?? 0) + 2;
  const keys: string[] = [];
  for (const l of lines.slice(w + 1)) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const lead = /^(\s*)/.exec(l)?.[1].length ?? 0;
    if (lead < indent) break;
    const m = new RegExp(`^ {${indent}}([\\w-]+):`).exec(l);
    if (m) keys.push(m[1]);
  }
  return keys;
}

describe("version.yml calls changesets/action with names it understands (#529)", () => {
  const step = changesetsStep(VERSION_YML);

  it("the pinned action is the major KNOWN was read from", () => {
    const m = /changesets\/action@[0-9a-f]{40}\s*#\s*v(\d+)\./.exec(step);
    assert.ok(m, "changesets/action must be SHA-pinned with a `# vX.Y.Z` comment");
    assert.equal(
      Number(m[1]),
      KNOWN.major,
      "changesets/action changed major: re-read its action.yml, update KNOWN and version.yml",
    );
  });

  it("every `with:` key is a real input", () => {
    const keys = withKeys(step);
    assert.ok(keys.includes("version-script"), `no version-script among ${keys.join(", ")}`);
    for (const k of keys) {
      assert.ok(KNOWN.inputs.includes(k), `changesets/action has no input "${k}"; it would be ignored`);
    }
  });

  it("the token is passed as an input, not as step env", () => {
    assert.ok(withKeys(step).includes("github-token"));
    assert.doesNotMatch(step, /^\s*GITHUB_TOKEN:/m, "v2 ignores env GITHUB_TOKEN");
  });

  it("the step keeps `id: changesets` (what every outputs reference reads)", () => {
    // Renamed, `steps.changesets.outputs.*` reads empty and the Tag release
    // step never fires: the same silent stall, with every name still valid.
    assert.match(step, /^\s*id:\s*changesets\s*$/m);
  });

  it("every outputs reference is a real output", () => {
    const refs = [...VERSION_YML.matchAll(/steps\.changesets\.outputs\.([\w-]+)/g)].map((m) => m[1]);
    assert.ok(refs.length > 0, "the Tag release step must read a changesets output");
    for (const r of refs) {
      assert.ok(KNOWN.outputs.includes(r), `changesets/action has no output "${r}"; it reads as empty`);
    }
  });

  it("@changesets/cli is on the major the action requires", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const spec: string = pkg.devDependencies["@changesets/cli"];
    const major = Number(/(\d+)/.exec(spec)?.[1]);
    assert.equal(major, KNOWN.cliMajor, `@changesets/cli ${spec}: changesets/action v${KNOWN.major} needs v${KNOWN.cliMajor}`);
  });
});
