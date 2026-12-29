import type { ServerResponse } from "node:http";
import type { Scope } from "../../packages/mausbot-sdk/src/index.ts";
import { refuse } from "./actions.ts";

/** How many requests can wait for news at once. Each holds a connection and about 60 KB of memory. */
export const WATCHERS_PER_BOT = 1_024;
export const WATCHERS_PER_SERVER = 4_096;
/** Seconds until a request that found no place should ask again. */
export const WATCH_RETRY_S = 5;

/** Whether a bot that has `used` places gets one more. The server's last eighth is for bots that use few, so the busiest never lock the others out. */
export function hasRoom(used: number, open: number, perBot: number, perServer: number) {
  return used < perBot && open < (used < perBot / 16 ? perServer : perServer * 7 / 8);
}

type Watcher = { scope?: Scope; wake(): void };

/** Requests held open until something changes at the installation they ask about. */
export function createWatchers() {
  const installations = new Map<string, Set<Watcher>>();
  let open = 0;
  return {
    /** Returns once `notify` names the installation and the scope, after `ms`, or when the client has gone. */
    wait(installation: string, scope: Scope | undefined, ms: number, res: ServerResponse) {
      const here = installations.get(installation) ?? new Set<Watcher>();
      if (!hasRoom(here.size, open, WATCHERS_PER_BOT, WATCHERS_PER_SERVER)) refuse(429, "watch_limit", { retryAfter: WATCH_RETRY_S });
      return new Promise<void>(resolve => {
        const watcher = { scope, wake };
        function wake() {
          here.delete(watcher);
          if (!here.size) installations.delete(installation);
          open--;
          clearTimeout(timer);
          res.off("close", wake);
          resolve();
        }
        const timer = setTimeout(wake, ms);
        installations.set(installation, here.add(watcher));
        open++;
        res.once("close", wake);
      });
    },
    /** Without `changed`, everyone who waits at the installation is woken. */
    notify(installation: string, changed?: Scope) {
      for (const { scope, wake } of installations.get(installation) ?? []) {
        if (!scope || !changed || (scope.subject === changed.subject && scope.resource === changed.resource)) wake();
      }
    },
    close() {
      for (const here of installations.values()) for (const { wake } of here) wake();
    },
  };
}
