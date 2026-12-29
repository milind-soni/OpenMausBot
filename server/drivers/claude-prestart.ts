// A Claude process started before its conversation's first message connects its tool servers at once. Some of
// OpenMausBot's own servers answer `tools/list` by asking the harness with the conversation's bearer, and the harness
// honours a bearer only while a turn runs, so that process lists nothing from them. Before the first turn takes the
// process it asks the CLI to connect those servers again (the SDK's `reconnectMcpServer`, answered once the server is
// connected and listed; Claude Code 2.1.321), now that the turn stands. A CLI that does not know the request cannot be
// started ahead at all.

import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";

/** The tool servers whose `tools/list` the harness answers: connected apps list through it too. Started ahead, those
 * answer from their last listing (mcp-list-front.ts) and list for real once connected again. */
const LISTED_BY_HARNESS: ReadonlySet<string> = new Set(["browser", "computer", "data", "email", "device", "icloudcalendar", "composio", OWN_APPS_SERVER]);
/** OpenMausBot's own servers among those: a pi process is not started ahead of a turn that mounts one. */
export const OWN_LISTED_BY_HARNESS: ReadonlySet<string> = new Set(["browser", "computer", "data", "email", "device", "icloudcalendar"]);
const RECONNECT_WAIT_MS = 3_000;

interface PrestartQuery {
  reconnectMcpServer(serverName: string): Promise<void>;
}

export function claudePrestartTools() {
  let unsupported = false;
  return {
    /** False once a CLI refused the request: nothing more is started ahead on this engine until the server restarts. */
    get usable(): boolean { return !unsupported; },
    /** One process's requests. `started` settles once the CLI has started up and taken its tool servers. */
    forProcess(query: PrestartQuery, started: Promise<unknown>, waitMs: number = RECONNECT_WAIT_MS) {
      let ready = false;
      let closed = false;
      const pending = new Set<(ok: boolean) => void>();
      void started.then((ok) => { ready = ok !== false && !closed; }, () => {});
      const ask = (serverName: string): Promise<boolean> => new Promise((resolve) => {
        const settle = (ok: boolean) => {
          if (!pending.delete(settle)) return;
          clearTimeout(timer);
          resolve(ok);
        };
        pending.add(settle);
        const timer = setTimeout(() => settle(false), waitMs);
        timer.unref?.();
        query.reconnectMcpServer(serverName).then(() => settle(!closed), (error: unknown) => {
          if (/unsupported/i.test(String((error as Error)?.message ?? error))) unsupported = true;
          settle(false);
        });
      });
      return {
        /** The CLI has started up and reads its input. */
        get ready(): boolean { return ready; },
        /** True once every server of `mounted` that lists through the harness is connected again; false when one could
         * not be, and the process must not be used. */
        async relist(mounted: readonly string[]): Promise<boolean> {
          const answers = await Promise.all(mounted.filter((name) => LISTED_BY_HARNESS.has(name)).map(ask));
          return answers.every(Boolean);
        },
        close(): void {
          closed = true;
          ready = false;
          for (const settle of Array.from(pending)) settle(false);
        },
      };
    },
  };
}
export type ClaudePrestartTools = ReturnType<ReturnType<typeof claudePrestartTools>["forProcess"]>;
