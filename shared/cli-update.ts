/** One AI command-line app installed outside the app (the person's own Claude Code, Codex, Gemini CLI…) with a newer
 * release out, or one whose update is running or just ended. GET /api/updates/clis lists them; POST
 * /api/updates/clis/:key starts that row's update in the background. */
export interface CliUpdateRow {
  /** Stands for one executable on this computer; several accounts of one AI can share it. */
  key: string;
  driverKind: string;
  /** The app's own name, such as "Claude Code". */
  name: string;
  /** The instances that run this executable. */
  instanceIds: string[];
  current: string;
  latest: string;
  state: "available" | "updating" | "updated" | "failed";
  /** What Update runs, or, with `manual`, what the person runs themselves; also offered after a failure. */
  command: string;
  /** The app can't tell safely how this copy was installed, so it runs nothing and shows `command` to copy. */
  manual?: true;
  /** `updated`: the version now installed. */
  version?: string;
  /** `failed`: one line of what went wrong, in English. */
  reason?: string;
}

export interface CliUpdatesAnswer {
  clis: CliUpdateRow[];
}
