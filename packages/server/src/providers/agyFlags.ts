/**
 * The hidden `--csrf_token` flag Antigravity CLI inbound depends on (ADR-170),
 * and how to read a check of it. Pure, shared by the spawn path
 * (gateway/agyControl.ts) and the drift probe (runtimeProbe.ts).
 */

export const AGY_CSRF_FLAG = "--csrf_token";

/** The argv that checks the flag without starting a session or a sign-in. */
export const AGY_CSRF_CHECK_ARGS = [`${AGY_CSRF_FLAG}=check`, "help"];

/**
 * What `agy --csrf_token=x help` says about the flag: true = accepted (exit
 * 0), false = agy doesn't know it (it exits 2 on an unknown flag, naming it),
 * null = can't tell (anything else, e.g. a timeout).
 */
export function csrfFlagVerdict(code: number, output: string): boolean | null {
  if (code === 0) return true;
  if (code === 2 && /not defined:\s*-+csrf_token/.test(output)) return false;
  return null;
}

/** The env a flag check runs with: a throwaway HOME, never a sign-in. */
export function agyCheckEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    BROWSER: "false",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  };
}
