import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createUsageRoutes, type UsageRouteDeps } from "../routes/usage.ts";

/** Opens pages on the usage routes over `dataDir`. `answered` is the status, undefined when none was sent; `close` is the
 * browser leaving before that. */
export function usagePages(dataDir: string, rowFor: UsageRouteDeps["rowFor"] = () => (row) => row, budget: UsageRouteDeps["budget"] = () => null) {
  const route = createUsageRoutes({
    dataDir, rowFor, budget, prices: () => null, caps: () => null, onPlan: () => false, currency: () => "USD", hasTenants: () => false,
    recorder: { liveTurns: () => [] }, messages: () => [], liveBot: () => null, heldValues: () => [], canSee: () => () => true,
  });
  return (path: string, res: EventEmitter = Object.assign(new EventEmitter(), { writableEnded: false })) => {
    const url = new URL(path, "http://localhost");
    let status: number | undefined;
    const answered = route({
      req: {} as IncomingMessage, res: Object.assign(res, { setHeader: () => res, writeHead: () => res }) as unknown as ServerResponse,
      url, path: url.pathname, method: "GET", auth: { kind: "owner" } as never, json: (_res, code) => { status = code; }, readBody: async () => ({}),
    }).then(() => status);
    return { answered, close: () => { res.emit("close"); } };
  };
}
