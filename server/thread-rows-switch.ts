// Whether this run writes thread rows beside bots.json and groups.json (docs/design/threads-in-sqlite.md, section 4 (b),
// "Switch"). Read once, when the Store opens. Precedence:
//   1. OMB_THREAD_ROWS=off|shadow in the environment: the local override for self-hosted servers and tests (a desktop's
//      server gets the app's environment, never a shell's, so it cannot be reached there);
//   2. the remote flag (thread-rows/flag.ts), which can only lower: rows off for the versions it names;
//   3. the release default: shadow in stage (b).
// When off, registry.db is never opened. There is no `read` yet (stage c).
export type ThreadRowsMode = "off" | "shadow";
export const THREAD_ROWS_ENV = "OMB_THREAD_ROWS";
/** 1: the test checks (rows equal the file after each flush; a named save that misses a thread change throws). trace: and
 * the change's own line is recorded for the error (server/thread-rows/trace.ts). */
export const THREAD_ROWS_CHECK_ENV = "OMB_THREAD_ROWS_CHECK";
export const THREAD_ROWS_RELEASE_DEFAULT: ThreadRowsMode = "shadow";

export type ThreadRowsSwitch = { mode: ThreadRowsMode; source: "environment" | "remote flag" | "release default" };

export function threadRowsSwitch(options: { env?: NodeJS.ProcessEnv; version: string; remoteRowsOff: (version: string) => boolean }): ThreadRowsSwitch {
  const asked = (options.env ?? process.env)[THREAD_ROWS_ENV]?.trim().toLowerCase();
  if (asked === "off" || asked === "shadow") return { mode: asked, source: "environment" };
  if (asked) console.warn(`${THREAD_ROWS_ENV}=${asked} is not off or shadow; ignored`);
  let off = false;
  try { off = options.remoteRowsOff(options.version); } catch {}
  if (off) return { mode: "off", source: "remote flag" };
  return { mode: THREAD_ROWS_RELEASE_DEFAULT, source: "release default" };
}

/** The environment says rows are off: the remote flag then decides nothing here, so nothing asks for it. */
export const threadRowsEnvOff = (env: NodeJS.ProcessEnv = process.env): boolean => env[THREAD_ROWS_ENV]?.trim().toLowerCase() === "off";
