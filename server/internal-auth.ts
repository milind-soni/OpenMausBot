import { createHash } from "node:crypto";

import type { SessionCredentials } from "./engine-prestart.ts";

const ENDED_KEPT = 500;
const LOG_AGAIN_MS = 60_000;

const digest = (token: string) => createHash("sha256").update(token).digest("base64url");
const heldBy = (sessions: SessionCredentials, asked: string) =>
  [...sessions.values()].some((slots) => [...slots.values()].some((held) => digest(held.token) === asked));

/** The running turns' capabilities by their bearer. It keeps the digests of the bearers last taken away, so a refused call
 * can say whether its bearer was one of them. */
export class InternalCapabilities<T> extends Map<string, T> {
  readonly #ended = new Set<string>();
  readonly #logged = new Map<string, number>();

  override set(token: string, capability: T): this {
    this.#ended.delete(digest(token));
    return super.set(token, capability);
  }

  override delete(token: string): boolean {
    const held = super.delete(token);
    if (held) this.#remember(token);
    return held;
  }

  override clear(): void {
    for (const token of this.keys()) this.#remember(token);
    super.clear();
  }

  /** What a refused caller is told, also written to the log: once a minute for the same call, since an engine that holds an
   * old bearer asks again and again. `sessions`: the bearers conversations hold between turns, which an engine started ahead
   * of the next message already calls with. Security: names no bearer and no conversation. */
  refusal(header: string | string[] | undefined, call: string, sessions: SessionCredentials = new Map(), now = Date.now()): string {
    const token = typeof header === "string" ? /^Bearer (.+)$/.exec(header)?.[1] : undefined;
    const asked = token && digest(token);
    const why = asked && this.#ended.has(asked)
      ? "this tool connection ended with its turn or was replaced. If every call fails this way, ask the person to restart MausBot."
      : asked && heldBy(sessions, asked)
        ? "this tool connection is waiting for the next message in its conversation and works only while one is being answered."
        : "this server did not give out this tool connection.";
    const line = `internal api: refused ${call}: ${why}`;
    if (now - (this.#logged.get(line) ?? -Infinity) >= LOG_AGAIN_MS) {
      for (const [old, at] of this.#logged) if (now - at >= LOG_AGAIN_MS) this.#logged.delete(old);
      this.#logged.set(line, now);
      console.warn(line);
    }
    return `unauthorized: ${why}`;
  }

  #remember(token: string): void {
    this.#ended.add(digest(token));
    for (const oldest of this.#ended) if (this.#ended.size > ENDED_KEPT) this.#ended.delete(oldest); else break;
  }
}
