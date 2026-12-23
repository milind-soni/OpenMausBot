import type { WebhookCredential } from "./webhooks.js";

const KEY = "omb-webhook-credentials";
type Store = Pick<Storage, "getItem" | "setItem">;
const keys = new WeakMap<Store, Promise<CryptoKey>>();
const encoder = new TextEncoder();

function isCredential(value: unknown): value is WebhookCredential {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const credential = value as Record<string, unknown>;
  return [credential.endpointUrl, credential.secret, credential.url].every(part => typeof part === "string" && part.length > 0);
}

// The non-exportable key must never be written alongside the localStorage records.
// Same-origin scripts still have access to decryption through Web Crypto.
async function acquire(store: Store): Promise<CryptoKey> {
  const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if (store !== webhookCredentialStore()) return candidate;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(KEY, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<CryptoKey>((resolve, reject) => {
      const tx = db.transaction("keys", "readwrite");
      const bucket = tx.objectStore("keys");
      const read = bucket.get("current");
      read.onsuccess = () => {
        if (!read.result) bucket.add(candidate, "current");
      };
      tx.oncomplete = () => resolve(read.result ?? candidate);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function keyFor(store: Store) {
  const pending = keys.get(store);
  if (pending) return pending;
  const key = acquire(store).catch(error => { keys.delete(store); throw error; });
  keys.set(store, key);
  return key;
}

function records(store: Store): Record<string, unknown> {
  const raw = store.getItem(KEY);
  const parsed = raw ? JSON.parse(raw) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid webhook credential store");
  return Object.assign(Object.create(null), parsed);
}

async function seal(store: Store, id: string, credential: WebhookCredential) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(id) },
    await keyFor(store), encoder.encode(JSON.stringify(credential)));
  const bytes = new Uint8Array(iv.length + cipher.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(cipher), iv.length);
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""));
}

async function unseal(store: Store, id: string, entry: string): Promise<unknown> {
  const bytes = Uint8Array.from(atob(entry), char => char.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: encoder.encode(id) },
    await keyFor(store), bytes.subarray(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

function locked<T>(action: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(KEY, action);
  return action();
}

export async function loadWebhookCredentials(store?: Store): Promise<Record<string, WebhookCredential>> {
  const result: Record<string, WebhookCredential> = Object.create(null);
  if (!store) return result;
  let entries: Record<string, unknown>;
  try { entries = records(store); } catch { return result; }
  for (const [id, entry] of Object.entries(entries)) {
    if (isCredential(entry)) {
      result[id] = entry;
      try {
        const sealed = await seal(store, id, entry);
        await locked(async () => {
          const current = records(store);
          if (JSON.stringify(current[id]) !== JSON.stringify(entry)) return;
          current[id] = sealed;
          store.setItem(KEY, JSON.stringify(current));
        });
      } catch { continue; }
    } else if (typeof entry === "string") {
      try {
        const value = await unseal(store, id, entry);
        if (isCredential(value)) result[id] = value;
      } catch { continue; }
    }
  }
  return result;
}

export async function saveWebhookCredential(store: Store | undefined, id: string, credential: WebhookCredential): Promise<void> {
  if (!store) return;
  await locked(async () => {
    const sealed = await seal(store, id, credential);
    const current = records(store);
    current[id] = sealed;
    store.setItem(KEY, JSON.stringify(current));
  });
}

export async function removeWebhookCredential(store: Store | undefined, id: string): Promise<void> {
  if (!store) return;
  await locked(async () => {
    const current = records(store);
    delete current[id];
    store.setItem(KEY, JSON.stringify(current));
  });
}

export function webhookCredentialStore(): Store | undefined {
  try { return typeof localStorage === "undefined" ? undefined : localStorage; }
  catch { return undefined; }
}
