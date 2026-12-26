import { z } from "zod";

import { base64Bytes, base64Url, hmacKey } from "./app-events";
import { sha256, utf8 } from "./common";

/** Changing it has nothing kept before count any more, in every data center at once. */
const VERSION = "v1";
/** The longest a request waits for the cache. */
const WAIT_MS = 300;
/** An HMAC-SHA256 as unpadded base64url. */
const TAG_LENGTH = 43;

/** Cloudflare's per-data-center cache; absent outside Workers. */
export function edgeCache(): Cache | undefined {
  return typeof caches === "undefined" ? undefined : (caches as unknown as { default?: Cache }).default;
}

async function promptly<T>(work: (cache: Cache) => Promise<T>): Promise<T | undefined> {
  const cache = edgeCache();
  if (!cache) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), WAIT_MS); });
  return Promise.race([work(cache), late]).catch(() => undefined).finally(() => clearTimeout(timer));
}

/**
 * One JSON value per set of ids, which the Worker instances of one data center share for at most `keepMs`. A shortcut
 * only: without a cache, or with one that fails or is slow, `read` has nothing.
 *
 * Security: whatever the cache holds, `read` returns only what this Worker wrote under these very ids with the project
 * key in use, and nothing older than `keepMs`. Ids reach a key only inside its SHA-256, and no log line at all.
 */
export function keptValues<T>(kind: string, keepMs: number, schema: z.ZodType<T>) {
  const entrySchema = z.object({ at: z.number(), value: schema });
  const address = async (ids: string[]) => `https://${kind}.invalid/${await sha256(JSON.stringify([VERSION, ...ids]))}`;
  const signed = (url: string, entry: string) => utf8(`${url}\n${entry}`);

  return {
    read: (env: Env, ids: string[]) => promptly(async (cache) => {
      const url = await address(ids);
      const stored = await (await cache.match(url))?.text() ?? "";
      const entry = stored.slice(TAG_LENGTH);
      const tag = base64Bytes(stored.slice(0, TAG_LENGTH), true);
      if (!tag || !await crypto.subtle.verify("HMAC", await hmacKey(env.COMPOSIO_API_KEY), tag, signed(url, entry))) return undefined;
      const { at, value } = entrySchema.parse(JSON.parse(entry));
      const age = Date.now() - at;
      return age >= 0 && age < keepMs ? { at, value } : undefined;
    }),

    /** `at`: when the value was true, which is what its age counts from. */
    async write(env: Env, ids: string[], value: T, at: number) {
      const cache = edgeCache();
      if (!cache) return;
      try {
        const url = await address(ids);
        const entry = JSON.stringify(entrySchema.parse({ at, value }));
        const tag = base64Url(await crypto.subtle.sign("HMAC", await hmacKey(env.COMPOSIO_API_KEY, "sign"), signed(url, entry)));
        // Cloudflare's put() resolves without storing a response marked no-store or private.
        const headers = { "cache-control": `public, max-age=${Math.ceil((at + keepMs - Date.now()) / 1_000)}` };
        await cache.put(url, new Response(tag + entry, { headers }));
      } catch {
        console.warn(JSON.stringify({ message: "value not kept in the data center's cache", kind }));
      }
    },

    /** Cloudflare drops it in this data center only. */
    drop: (ids: string[]) => promptly(async (cache) => cache.delete(await address(ids))),
  };
}
