import { createHash } from "node:crypto";

import { TokenRequest } from "./mcp-oauth-form.ts";
import type { McpRefreshResult } from "./mcp-oauth-refresh.ts";
import type { McpOAuthRecord } from "./mcp-oauth-store.ts";

const RECONNECT_WAIT_MS = 1_000;

export interface Renewal {
  key: string;
  name: string;
  record: McpOAuthRecord;
  request: TokenRequest;
  done: Promise<McpRefreshResult>;
}

/** Whether one of `work` settles before `ms` pass. */
async function settlesWithin(work: Array<Promise<unknown>>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([late, ...work.map((each) => each.then(() => true))]); } finally { clearTimeout(timer); }
}

/** The renewals under way, one at a time per sign-in, and the sign-ins whose last renewal could not connect. */
export class McpRenewals {
  private readonly underWay = new Map<string, Renewal>();
  /** Renewal.key by name. */
  private readonly unconnected = new Map<string, string>();
  /** The sign-in whose old token was last given out while its renewal went on, by name. */
  private readonly lent = new Map<string, McpOAuthRecord>();
  private readonly reconnectWaitMs: number;

  constructor(reconnectWaitMs = RECONNECT_WAIT_MS) {
    this.reconnectWaitMs = reconnectWaitMs;
  }

  run(name: string, record: McpOAuthRecord, renew: (request: TokenRequest) => Promise<McpRefreshResult>): Renewal {
    const key = createHash("sha256").update(JSON.stringify([name, record])).digest("base64");
    const pending = this.underWay.get(key);
    if (pending) return pending;
    const request = new TokenRequest();
    const done = renew(request).then((result) => {
      if (result.unconnected) this.unconnected.set(name, key);
      else if (result.outcome) this.unconnected.delete(name);
      return result;
    }).finally(() => this.underWay.delete(key));
    const renewal: Renewal = { key, name, record, request, done };
    this.underWay.set(key, renewal);
    return renewal;
  }

  /** The renewed token. After a renewal that could not connect, this waits only `reconnectWaitMs` for a connection while
   * the renewal goes on; once connected it waits for the answer, however slow. `current`: whether the sign-in is still the
   * one being renewed. */
  async token({ key, name, record, request, done }: Renewal, current: () => boolean): Promise<string | null> {
    if (this.unconnected.get(name) !== key || await settlesWithin([request.sent, done], this.reconnectWaitMs)) return (await done).token;
    void done.catch((error: unknown) => console.error("mcp sign-in: a renewal failed", error));
    const { access, expiresAt = 0 } = record.tokens!;
    if (expiresAt <= Date.now() || !current()) return null;
    this.lent.set(name, record);
    return access;
  }

  /** Whether a message was given `access` while the renewal of `record`'s own sign-in went on. */
  gaveOut(name: string, record: McpOAuthRecord, access: string): boolean {
    const from = this.lent.get(name);
    return from?.tokens?.access === access && from.url === record.url && from.signedInAt === record.signedInAt;
  }

  forget(name: string): void {
    this.unconnected.delete(name);
    this.lent.delete(name);
  }

  /** Gives up the requests that surely have not left, so their refresh tokens stay good after a restart. */
  abandonUnsent(stillGood: (name: string, refresh: string) => void): void {
    for (const { name, record, request } of this.underWay.values()) {
      if (!record.tokens?.refresh || !request.abandonUnsent()) continue;
      try {
        stillGood(name, record.tokens.refresh);
      } catch (error) {
        console.error(`mcp sign-in: ${name} may need a new sign-in after the restart`, error instanceof Error ? error.message : "");
      }
    }
  }
}
