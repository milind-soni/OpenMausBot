import { createHash } from "node:crypto";

export const MAX_WORKSPACES = 3;
export const MAX_BYTES = 1024 * 1024;
export const WARM_MS = 3 * 60_000;
const id = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hash = value => createHash("sha256").update(value).digest("hex");

function lowMemory() {
  const info = process.getSystemMemoryInfo?.();
  return info && (info.available ?? info.free + (info.purgeable ?? 0)) < 128 * 1024;
}

export function warmWorkspaces({ pressure = lowMemory, now = Date.now } = {}) {
  const recent = new Map();
  let account = null;
  function remove(origin) {
    const entry = recent.get(origin);
    if (!entry) return;
    clearTimeout(entry.timer);
    recent.delete(origin);
  }
  function clear() {
    for (const origin of recent.keys()) remove(origin);
  }
  function touch(origin, entry) {
    remove(origin);
    entry.until = now() + WARM_MS;
    entry.timer = setTimeout(() => remove(origin), WARM_MS);
    entry.timer.unref?.();
    recent.set(origin, entry);
  }
  function access(origin, action, key, value) {
    if (pressure()) { clear(); return null; }
    if (action === "drop") { remove(origin); return null; }
    if (action === "save") {
      if (!id(key) || typeof value !== "string" || !value || value.length > MAX_BYTES || Buffer.byteLength(value) > MAX_BYTES) return null;
      remove(origin);
      if (recent.size >= MAX_WORKSPACES) remove(recent.keys().next().value);
      const bytes = Buffer.from(value);
      touch(origin, { bytes, validator: hash(key), digest: hash(bytes) });
      return null;
    }
    const entry = recent.get(origin);
    if (!entry) return null;
    if (entry.until <= now()) { remove(origin); return null; }
    // The validator can be offered by a new document, but never unlocks the previous document's data.
    if (action === "validator") return entry.validator;
    if (action !== "read" || !id(key) || hash(key) !== entry.validator || value !== entry.digest) return null;
    touch(origin, entry);
    return entry.bytes.toString();
  }
  return {
    clear,
    recent: origin => Boolean(access(origin, "validator")),
    accountChanged(next) { if (next !== account) clear(); account = next; },
    install(ipc, allowed) {
      ipc.handle("workspaces:warm", (event, ...args) => {
        if (!allowed(event)) return null;
        const url = URL.parse(event.senderFrame.url);
        if (!url || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) return null;
        return access(url.origin, ...args);
      });
    },
  };
}
