import type { WebhookCredential } from "./webhooks.js";

const KEY = "omb-webhook-credentials";
const KEY_ID = "omb-webhook-key";
const ENCRYPTED_PREFIX = "omb-enc:";

type Store = Pick<Storage, "getItem" | "setItem"> | undefined;

function isCredential(value: unknown): value is WebhookCredential {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return [candidate.endpointUrl, candidate.secret, candidate.url].every(
    (part) => typeof part === "string" && part.length > 0,
  );
}

/** Key promise cache scoped by store identity, so independent stores (tests,
 * separate renderer contexts) each initialize and persist their own key.
 * Calls sharing the same store reuse one promise. Cleared on failure so later
 * calls retry after the stored key is repaired. */
const keyPromiseByStore = new Map<Store, Promise<CryptoKey>>();

async function subtleKey(store: Store): Promise<CryptoKey> {
  let promise = keyPromiseByStore.get(store);
  if (!promise) {
    promise = (async () => {
      const acquireKey = async () => {
        const raw = store?.getItem(KEY_ID);
        if (raw) {
          const jwk = JSON.parse(raw) as JsonWebKey;
          return crypto.subtle.importKey("jwk", jwk, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
        }
        const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
          "encrypt",
          "decrypt",
        ]);
        const jwk = await crypto.subtle.exportKey("jwk", key);
        store?.setItem(KEY_ID, JSON.stringify(jwk));
        return key;
      };
      // Atomic read-or-create across same-origin contexts. navigator.locks is
      // only available in browser contexts; tests and Node fall back to a plain
      // read-then-write (each tab has its own module instance, so cross-tab
      // races are a browser-only concern).
      if (typeof navigator !== "undefined" && (navigator as { locks?: unknown }).locks) {
        return (navigator as { locks: { request: (name: string, fn: () => Promise<unknown>) => Promise<unknown> } }).locks.request("omb-webhook-key", async () => {
          // Re-read inside the lock: another context may have created the key.
          return acquireKey();
        }) as Promise<CryptoKey>;
      }
      return acquireKey();
    })().catch((error) => {
      keyPromiseByStore.delete(store);
      throw error;
    });
    keyPromiseByStore.set(store, promise);
  }
  return promise;
}

async function encryptValue(store: Store, plaintext: string): Promise<string> {
  const key = await subtleKey(store);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(cipher), iv.length);
  return ENCRYPTED_PREFIX + btoa(String.fromCharCode(...combined));
}

async function decryptValue(store: Store, ciphertext: string): Promise<string> {
  // Legacy plaintext: no prefix, return as-is for backwards compatibility.
  if (!ciphertext.startsWith(ENCRYPTED_PREFIX)) return ciphertext;
  const body = ciphertext.slice(ENCRYPTED_PREFIX.length);
  try {
    const key = await subtleKey(store);
    const combined = Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0));
    const iv = combined.subarray(0, 12);
    const cipher = combined.subarray(12);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return new TextDecoder().decode(plain);
  } catch {
    // Encrypted entry that cannot be decrypted.
    throw new Error("Unable to decrypt credential");
  }
}

/** Raw stored credential records, ciphertext preserved. Aborts on invalid JSON. */
function readRawRecords(store: Store): Record<string, unknown> {
  const raw = store?.getItem(KEY);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid credential store");
  return parsed as Record<string, unknown>;
}

/** Decrypted credential map for loading; skips undecryptable entries. */
async function readCredentials(store: Store): Promise<Record<string, WebhookCredential>> {
  try {
    const records = readRawRecords(store);
    const out: Record<string, WebhookCredential> = {};
    for (const [webhookId, entry] of Object.entries(records)) {
      if (!isCredential(entry)) continue;
      try {
        out[webhookId] = {
          endpointUrl: await decryptValue(store, entry.endpointUrl),
          secret: await decryptValue(store, entry.secret),
          url: await decryptValue(store, entry.url),
        };
      } catch {
        // Skip credentials that can no longer be decrypted.
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function loadWebhookCredentials(store: Store): Promise<Record<string, WebhookCredential>> {
  return readCredentials(store);
}

let writeLock = Promise.resolve();

/** Serializes writes across mutations. A failed mutation keeps a recovered
 * promise as the queue tail so later saves/removals still run, while the
 * original mutation's rejection reaches its caller. */
async function serializeWrite(fn: () => Promise<void>): Promise<void> {
  const current = writeLock;
  const queued = current.then(fn);
  writeLock = queued.catch(() => undefined);
  await queued;
}

export async function saveWebhookCredential(
  store: Store,
  webhookId: string,
  credential: WebhookCredential,
): Promise<void> {
  await serializeWrite(async () => {
    const records = readRawRecords(store);
    records[webhookId] = {
      endpointUrl: await encryptValue(store, credential.endpointUrl),
      secret: await encryptValue(store, credential.secret),
      url: await encryptValue(store, credential.url),
    };
    store?.setItem(KEY, JSON.stringify(records));
  });
}

export async function removeWebhookCredential(store: Store, webhookId: string): Promise<void> {
  await serializeWrite(async () => {
    const records = readRawRecords(store);
    delete records[webhookId];
    store?.setItem(KEY, JSON.stringify(records));
  });
}

export function webhookCredentialStore(): Store {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
