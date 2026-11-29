import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * scripts/install.sh is bash-only (`[[ ]]`, `set -o pipefail`, `<<<`) and
 * does not re-exec itself under bash. On Debian/Ubuntu `sh` is dash, so a
 * `curl … install.sh | sh` one-liner dies there (`dash -n` on it: "Syntax
 * error: redirection unexpected"). The /release skill's footer told users
 * exactly that, and v0.9.0 shipped it.
 * This guard fails if any tracked file tells someone to pipe the installer,
 * or any curl/wget download, into plain `sh`/`dash` instead of `bash`.
 *
 * Exempt: the ADR files in docs/decisions/ (append-only, hash-locked history: an ADR quoting
 * the old command is a record, not an instruction) and this file's fixtures.
 */

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = "scripts/install-pipe-bash.test.ts";
function isExempt(file: string): boolean {
  return /^docs\/decisions\/ADR-\d{3,}-[^/]+\.md$/.test(file) || file === SELF;
}

/** A line that is about one of our installers or a download. */
const CONTEXT = /install(?:-source)?\.sh|\bcurl\b|\bwget\b/;

/**
 * Plain sh or dash, optionally by path (`/bin/sh`). The lookahead keeps
 * `sh.exe`, `sh-agent` and `shasum` out but lets prose end in "| sh.".
 */
const PLAIN_SH = String.raw`(?:(?:/usr)?/bin/)?(?:sh|dash)(?![\w-]|\.\w)`;
/** What may sit between the pipe and the shell: `VAR=x` (quoted too),
 *  `env`, `sudo`, `command`, `exec`, and flags with an optional argument
 *  (`sudo -u root`). */
const WRAPPER = String.raw`(?:(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)|env|sudo|command|exec|-\S+(?:\s+(?!-|(?:sh|dash)\b)\S+)?)\s+)*`;
/** Shell-token boundary before a bare `sh` (start, space, quote, `;&|(`). */
const START = String.raw`(?:^|[\s\x60'"(;&|])`;

/**
 * Forms caught:
 *   … | sh     … | sudo -E sh     … | VERSION=1.2.3 sh     … | /bin/sh
 *   curl|sh    sh -c "$(curl …)"  sh <(curl …)            sh install.sh
 *   |& sh      | command sh       | VERSION="1 2" sh       sh -c "`curl …`"
 * A `||` is not a pipe; `bash`, `zsh` and `install.sh` itself don't match.
 */
const SHELL_FORMS = [
  new RegExp(String.raw`(?<!\|)\|&?(?!\|)\s*${WRAPPER}${PLAIN_SH}`),
  new RegExp(String.raw`${START}${PLAIN_SH}\s+(?:-c\s+["']?(?:\$\(|\x60)|<\()`),
  new RegExp(
    String.raw`${START}${PLAIN_SH}\s+(?:-\S+\s+)*\S*install(?:-source)?\.sh\b`,
  ),
];

function pipesToPlainSh(line: string): boolean {
  return CONTEXT.test(line) && SHELL_FORMS.some((re) => re.test(line));
}

/** Lines with `\`-continuations joined, each tagged with its first line. */
function logicalLines(text: string): { n: number; line: string }[] {
  const out: { n: number; line: string }[] = [];
  let open: { n: number; line: string } | null = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    const cont = /\\\s*$/.test(raw);
    const part = cont ? raw.replace(/\\\s*$/, " ") : raw;
    if (open) open.line += part;
    else open = { n: i + 1, line: part };
    if (!cont) {
      out.push(open);
      open = null;
    }
  });
  if (open) out.push(open);
  return out;
}

function trackedFiles(): string[] {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return execFileSync("git", ["ls-files", "-z"], { cwd: repo, env })
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
}

describe("installer one-liners pipe to bash, never plain sh", () => {
  it("matcher: flags every plain-sh form", () => {
    const bad = [
      "curl -fsSL https://x/install.sh | sh",
      "curl -fsSL https://x/install.sh|sh && autonomos start",
      "`curl -fsSL https://x/install.sh | sh`",
      "curl -fsSL https://x/install.sh | VERSION=0.6.1 sh",
      "curl -fsSL https://x/install.sh | sudo -E sh",
      "curl -fsSL https://x/install.sh | dash",
      "- Installed via curl|sh? Re-run the installer",
      'sh -c "$(curl -fsSL https://x/install.sh)"',
      "sh <(curl -fsSL https://x/install.sh)",
      "| `curl … install.sh \\| sh` |",
      "curl -fsSL https://x/install.sh | /bin/sh",
      "curl -fsSL https://x/install.sh | sudo -u root sh",
      "curl -fsSL https://x/install.sh | env VERSION=1 sh",
      "Run curl -fsSL https://x/install.sh | sh.",
      "sh scripts/install.sh",
      "sh ./install-source.sh --prefix ~/x",
      "curl -fsSL https://x/install.sh -o install.sh && sh install.sh",
      "curl -fsSL https://x/install.sh |& sh",
      "curl -fsSL https://x/install.sh | command sh",
      'curl -fsSL https://x/install.sh | VERSION="1 2" sh',
      'sh -c "`curl -fsSL https://x/install.sh`"',
    ];
    for (const line of bad)
      assert.ok(pipesToPlainSh(line), `should flag: ${line}`);
  });

  it("matcher: leaves bash and look-alikes alone", () => {
    const ok = [
      "curl -fsSL https://x/install.sh | bash",
      "curl -fsSL https://x/install.sh | VERSION=0.6.1 bash",
      "curl -fsSL https://x/install.sh | sudo bash",
      "curl -fsSL https://x/install.sh | zsh",
      "curl -fsSL https://x/SHA256SUMS | shasum -a 256 -c",
      "bash scripts/install.sh",
      "sh scripts/run.sh   # not a download",
      "curl -fsSL https://x/install.sh -o install.sh && bash install.sh",
      "ps aux | sh-agent",
      "command -v curl || sh fallback.sh",
      "curl -fsSL https://x/install.sh | sh.exe",
    ];
    for (const line of ok)
      assert.ok(!pipesToPlainSh(line), `should pass: ${line}`);
  });

  it("matcher: a command split with \\ is checked as one line", () => {
    const text = "curl -fsSL https://x/install.sh \\\n  | sh\nnext";
    const lines = logicalLines(text);
    assert.deepEqual(
      lines.map((l) => l.n),
      [1, 3],
    );
    assert.ok(pipesToPlainSh(lines[0].line));
  });

  it("no tracked file pipes an installer into plain sh", () => {
    const files = trackedFiles();
    assert.ok(files.length > 100, `only ${files.length} tracked files`);
    assert.ok(files.includes("scripts/install.sh"), "precondition: scan root");
    const hits: string[] = [];
    const missing: string[] = [];
    const binary: string[] = [];
    let scanned = 0;
    for (const f of files) {
      if (isExempt(f)) continue;
      let text: string;
      try {
        text = readFileSync(join(repo, f), "utf8");
      } catch (e) {
        // Deleted in the working tree, or a submodule dir. Anything else
        // (EACCES, EMFILE…) is a broken scan, not a pass.
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "EISDIR") throw e;
        missing.push(`${f} (${code})`);
        continue;
      }
      if (text.includes("\0")) {
        binary.push(f);
        continue;
      }
      scanned++;
      for (const { n, line } of logicalLines(text))
        if (pipesToPlainSh(line)) hits.push(`${f}:${n}: ${line.trim()}`);
    }
    // Every skip is accounted for, so a scan that silently reads nothing
    // (sparse checkout, a UTF-16 doc) fails instead of passing.
    assert.ok(missing.length <= 5, `unreadable: ${missing.join(", ")}`);
    const odd = binary.filter(
      (f) => !/\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|otf|gz|tgz|zip|pdf)$/i.test(f),
    );
    assert.deepEqual(odd, [], "NUL bytes in a file that should be text");
    assert.ok(scanned > 500, `only ${scanned} of ${files.length} scanned`);
    assert.deepEqual(
      hits,
      [],
      `our installers are bash-only, and on Debian/Ubuntu sh is dash. Run them with bash (\`| bash\`, \`bash install.sh\`):\n${hits.join("\n")}`,
    );
  });
});
