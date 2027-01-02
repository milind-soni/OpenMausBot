// Keeps portable AI API keys and custom providers in step between this computer and the person's own My Cloud.
//
// Security:
// - Secrets never leave this computer over HTTP: main reads them from the local server over Electron's private
//   utility-process port (`handoff({ kind: "provider-keys" })`) and sends them only to the signed-in person's own
//   My Cloud over their authenticated owner session.
// - The sync ledger written to disk (`provider-keys-sync.json`) holds ONLY SHA-256 digests per scope, never a key.
// - A sleeping My Cloud is never woken: every read carries BACKGROUND_HEADERS and checks cloud power first.
// - OAuth subscriptions (Claude, Codex, Copilot, ChatGPT Plan) and local-only model endpoints stay per place.
import { createHash } from "node:crypto";

import { asleepAnswer, BACKGROUND_HEADERS } from "./cloud-power.mjs";

export const PROVIDER_KEYS_SYNC_FILE = "provider-keys-sync.json";
export const SYNC_QUIET_MS = 15_000;
export const SYNC_EVERY_MS = 45_000;
export const SYNC_MIN_GAP_MS = 15_000;
const TIMEOUT_MS = 15_000;
const KEY_ENTRY = /^key:[\w-]{1,40}$/u;
const CUSTOM_ENTRY = /^custom:(?:openai-compat|claude-endpoint|codex-endpoint):[0-9a-f]{16}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function normalizeEndpointUrl(raw) {
  if (typeof raw !== "string") return null;
  let parsed;
  try { parsed = new URL(raw.trim()); } catch { return null; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

/** Deterministic sync key for one custom provider across places; matches `customSyncKey` in server/provider-keys-sync.ts. */
export function customSyncKey(kind, url, displayName) {
  const normalizedUrl = (normalizeEndpointUrl(url) ?? String(url).trim()).toLowerCase();
  const normalizedName = String(displayName).trim().toLowerCase();
  const hash = createHash("sha256").update(`${kind}\0${normalizedUrl}\0${normalizedName}`).digest("hex").slice(0, 16);
  return `custom:${kind}:${hash}`;
}

/** Parses non-secret provider digests (`key:<id>` and `custom:<kind>:<hash16>` -> sha256 hex). */
export function parseDigests(raw) {
  if (!record(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((KEY_ENTRY.test(key) || CUSTOM_ENTRY.test(key)) && typeof value === "string" && DIGEST.test(value)) out[key] = value;
  }
  return out;
}

/** Indexes custom providers from a server's `GET /api/instances` response by their deterministic sync key. */
export function indexCustomInstances(body) {
  const list = Array.isArray(body?.instances) ? body.instances : [];
  const byKey = new Map();
  for (const item of list) {
    if (!record(item) || typeof item.instanceId !== "string" || typeof item.displayName !== "string" || !item.displayName.trim()) continue;
    if (item.driver === "openai-compat" && item.instanceId.startsWith("openai-compat-") && typeof item.url === "string" && item.url) {
      byKey.set(customSyncKey("openai-compat", item.url, item.displayName), item.instanceId);
    } else if (record(item.claudeEndpoint) && typeof item.claudeEndpoint.baseUrl === "string" && item.claudeEndpoint.baseUrl) {
      byKey.set(customSyncKey("claude-endpoint", item.claudeEndpoint.baseUrl, item.displayName), item.instanceId);
    } else if (record(item.codexEndpoint) && typeof item.codexEndpoint.baseUrl === "string" && item.codexEndpoint.baseUrl) {
      byKey.set(customSyncKey("codex-endpoint", item.codexEndpoint.baseUrl, item.displayName), item.instanceId);
    }
  }
  return byKey;
}

/**
 * Three-way planner for provider keys and custom providers between this computer and My Cloud.
 * Never deletes a key from either side, and never silently overwrites two independently-set keys on first sync.
 *
 * `cloudDigests`: map of key -> sha256 when My Cloud reports digests; `null` for an older My Cloud (fall back to
 * `cloudHeldKeys` and `cloudCustomKeys`, which mark presence without a digest).
 */
export function planProviderKeySync({ localDigests, cloudDigests, cloudHeldKeys = [], cloudCustomKeys = [], baseline = {} }) {
  const heldSet = new Set(cloudHeldKeys);
  const customSet = new Set(cloudCustomKeys);
  const allKeys = new Set([
    ...Object.keys(localDigests),
    ...Object.keys(cloudDigests ?? {}),
  ]);
  const pushKeys = [];
  const pushCustoms = [];
  const pullKeys = [];
  const pullCustoms = [];
  const confirmed = {};
  const addTo = (key, keyList, customList) => {
    if (KEY_ENTRY.test(key)) keyList.push(key);
    else if (CUSTOM_ENTRY.test(key)) customList.push(key);
  };

  for (const key of allKeys) {
    const local = localDigests[key] ?? null;
    const cloud = cloudDigests ? (cloudDigests[key] ?? null) : (heldSet.has(key) || customSet.has(key) ? "present" : null);
    const base = typeof baseline[key] === "string" && DIGEST.test(baseline[key]) ? baseline[key] : null;

    if (local !== null && cloud !== null && local === cloud) {
      confirmed[key] = local;
      continue;
    }
    if (local !== null && cloud === null) {
      if (base === null || local !== base) addTo(key, pushKeys, pushCustoms);
      continue;
    }
    if (local === null && cloud !== null && cloud !== "present") {
      if (base === null || cloud !== base) addTo(key, pullKeys, pullCustoms);
      continue;
    }
    if (local !== null && cloud === "present") {
      if (base !== null && local !== base) addTo(key, pushKeys, pushCustoms);
      else if (base === null) confirmed[key] = local;
      continue;
    }
    if (local !== null && cloud !== null) {
      if (base !== null && local !== base && cloud === base) addTo(key, pushKeys, pushCustoms);
      else if (base !== null && cloud !== base && local === base) addTo(key, pullKeys, pullCustoms);
    }
  }

  return { pushKeys, pushCustoms, pullKeys, pullCustoms, confirmed };
}

function sanitizeConfigFragment(key, fragment) {
  if (!record(fragment)) return null;
  if (key === "key:anthropic" && record(fragment.anthropic)) {
    return { ...fragment, anthropic: { ...fragment.anthropic, everyClaudeBot: false } };
  }
  return fragment;
}

async function applyCustomProvider(call, custom, existingId) {
  if (!record(custom) || typeof custom.kind !== "string") return false;
  if (custom.kind === "openai-compat") {
    if (existingId) {
      const patch = {
        url: custom.url,
        apiKey: custom.key,
        ...(Array.isArray(custom.models) ? { models: custom.models } : {}),
        ...(custom.customHeaders !== undefined ? { customHeaders: custom.customHeaders } : {}),
      };
      const res = await call("PATCH", `/api/instances/${encodeURIComponent(existingId)}`, patch);
      return Boolean(res?.ok);
    }
    const body = {
      displayName: custom.displayName,
      url: custom.url,
      key: custom.key,
      ...(Array.isArray(custom.models) ? { models: custom.models } : {}),
      ...(custom.customHeaders !== undefined ? { customHeaders: custom.customHeaders } : {}),
    };
    const res = await call("POST", "/api/instances/openai-compat", body);
    return Boolean(res?.ok);
  }
  if (custom.kind === "claude-endpoint") {
    const body = {
      displayName: custom.displayName,
      baseUrl: custom.baseUrl,
      token: custom.token,
      ...(custom.model ? { model: custom.model } : {}),
      ...(custom.opusModel ? { opusModel: custom.opusModel } : {}),
      ...(custom.sonnetModel ? { sonnetModel: custom.sonnetModel } : {}),
      ...(custom.haikuModel ? { haikuModel: custom.haikuModel } : {}),
      ...(custom.smallFastModel ? { smallFastModel: custom.smallFastModel } : {}),
      ...(custom.cacheKeepWarm === true ? { cacheKeepWarm: true } : {}),
    };
    const route = existingId ? `/api/instances/${encodeURIComponent(existingId)}/claude-endpoint` : "/api/instances/claude-endpoint";
    const res = await call(existingId ? "PATCH" : "POST", route, body);
    return Boolean(res?.ok);
  }
  if (custom.kind === "codex-endpoint") {
    const body = {
      displayName: custom.displayName,
      baseUrl: custom.baseUrl,
      token: custom.token,
      ...(custom.model ? { model: custom.model } : {}),
    };
    const route = existingId ? `/api/instances/${encodeURIComponent(existingId)}/codex-endpoint` : "/api/instances/codex-endpoint";
    const res = await call(existingId ? "PATCH" : "POST", route, body);
    return Boolean(res?.ok);
  }
  return false;
}

function readLedger(store) {
  try {
    const raw = store.read();
    if (record(raw) && raw.v === 1 && record(raw.scopes)) return raw;
  } catch {}
  return { v: 1, scopes: {} };
}

function writeLedger(store, data) {
  try { store.write(data); } catch {}
}

/**
 * Main-process controller that keeps portable provider API keys and custom providers in step between this computer
 * and the signed-in person's own My Cloud.
 */
export function createProviderKeysSync({
  cloud,
  powerChecked,
  napped = () => {},
  localRequest,
  handoff,
  fetch: fetchImpl = globalThis.fetch,
  store,
  focused = () => true,
  log = () => {},
  quietMs = SYNC_QUIET_MS,
  everyMs = SYNC_EVERY_MS,
  minGapMs = SYNC_MIN_GAP_MS,
  now = Date.now,
  setTimer = setInterval,
  clearTimer = clearInterval,
}) {
  const startedAt = now();
  let running = null;
  let lastRunAt = -Infinity;
  let closed = false;

  const jsonResponse = async (res) => {
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body, res };
  };

  const localCall = async (method, route, body) => {
    const init = {
      method,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    return jsonResponse(await localRequest(route, init));
  };

  const cloudCall = (origin) => async (method, route, body) => {
    const init = {
      method,
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "application/json",
        origin,
        ...BACKGROUND_HEADERS,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    const res = await fetchImpl(`${origin}${route}`, init);
    if (asleepAnswer(res)) { napped(); await res.body?.cancel?.().catch(() => {}); return { ok: false, status: 503, asleep: true, body: null }; }
    return jsonResponse(res);
  };

  async function run(force) {
    if (closed) return { synced: false, reason: "closed" };
    const mine = cloud();
    if (!mine?.origin || !mine.account || mine.signedOut || mine.asleep) return { synced: false, reason: "unavailable" };
    if (!force) {
      if (now() - startedAt < quietMs) return { synced: false, reason: "quiet" };
      if (now() - lastRunAt < minGapMs) return { synced: false, reason: "recent" };
    }
    const awake = await powerChecked().catch(() => false);
    if (!awake || cloud()?.asleep) return { synced: false, reason: "asleep" };
    const current = cloud();
    if (!current?.origin || current.origin !== mine.origin || current.account !== mine.account) return { synced: false, reason: "changed" };
    lastRunAt = now();

    const localListed = await localCall("GET", "/api/cloud-connections").catch(() => null);
    const localEnvId = typeof localListed?.body?.computer?.environmentId === "string" ? localListed.body.computer.environmentId : null;
    const localDigests = parseDigests(localListed?.body?.providerDigests);
    if (!localListed?.ok || !localEnvId || !localDigests) return { synced: false, reason: "local-unready" };

    const askCloud = cloudCall(mine.origin);
    const cloudListed = await askCloud("GET", "/api/cloud-connections").catch(() => null);
    if (!cloudListed?.ok) return { synced: false, reason: cloudListed?.asleep ? "asleep" : "cloud-unready" };
    const cloudEnvId = typeof cloudListed.body?.computer?.environmentId === "string" ? cloudListed.body.computer.environmentId : null;
    if (!cloudEnvId || cloudEnvId === localEnvId) return { synced: false, reason: "same-server" };

    const cloudDigests = parseDigests(cloudListed.body?.providerDigests);
    const cloudHeldKeys = Array.isArray(cloudListed.body?.heldKeys) ? cloudListed.body.heldKeys.filter((id) => typeof id === "string") : [];
    let cloudInstances = null;
    let cloudCustomKeys = [];
    if (!cloudDigests) {
      const listed = await askCloud("GET", "/api/instances").catch(() => null);
      if (listed?.ok) {
        cloudInstances = indexCustomInstances(listed.body);
        cloudCustomKeys = [...cloudInstances.keys()];
      }
    }

    const scopeKey = `${mine.account}\n${mine.origin}\n${localEnvId}\n${cloudEnvId}`;
    const ledger = readLedger(store);
    const baseline = record(ledger.scopes[scopeKey]?.entries) ? { ...ledger.scopes[scopeKey].entries } : {};
    const plan = planProviderKeySync({ localDigests, cloudDigests, cloudHeldKeys, cloudCustomKeys, baseline });

    let baselineDirty = false;
    for (const [k, digest] of Object.entries(plan.confirmed)) {
      if (baseline[k] !== digest) { baseline[k] = digest; baselineDirty = true; }
    }

    const pushed = [];
    const pulled = [];

    if (plan.pushKeys.length || plan.pushCustoms.length) {
      const localSecrets = await handoff({ kind: "provider-keys" }).catch(() => null);
      const snapshot = record(localSecrets?.providerKeys) ? localSecrets.providerKeys : null;
      if (snapshot) {
        for (const key of plan.pushKeys) {
          const fragment = sanitizeConfigFragment(key, snapshot.providers?.[key]);
          if (!fragment) continue;
          const saved = await askCloud("PATCH", "/api/config", fragment).catch(() => null);
          if (saved?.ok) {
            baseline[key] = localDigests[key];
            baselineDirty = true;
            pushed.push(key);
          }
        }
        if (plan.pushCustoms.length) {
          if (!cloudInstances) {
            const listed = await askCloud("GET", "/api/instances").catch(() => null);
            cloudInstances = listed?.ok ? indexCustomInstances(listed.body) : new Map();
          }
          for (const key of plan.pushCustoms) {
            const custom = snapshot.customs?.[key];
            if (!custom) continue;
            const ok = await applyCustomProvider(askCloud, custom, cloudInstances.get(key) ?? null).catch(() => false);
            if (ok) {
              baseline[key] = localDigests[key];
              baselineDirty = true;
              pushed.push(key);
            }
          }
        }
      }
    }

    if (plan.pullKeys.length || plan.pullCustoms.length) {
      const exported = await askCloud("POST", "/api/cloud-connections/provider-keys", {}).catch(() => null);
      const snapshot = exported?.ok && record(exported.body) ? exported.body : null;
      if (snapshot) {
        for (const key of plan.pullKeys) {
          const fragment = sanitizeConfigFragment(key, snapshot.providers?.[key]);
          if (!fragment) continue;
          const saved = await localCall("PATCH", "/api/config", fragment).catch(() => null);
          if (saved?.ok) {
            baseline[key] = cloudDigests[key];
            baselineDirty = true;
            pulled.push(key);
          }
        }
        if (plan.pullCustoms.length) {
          const listed = await localCall("GET", "/api/instances").catch(() => null);
          const localInstances = listed?.ok ? indexCustomInstances(listed.body) : new Map();
          for (const key of plan.pullCustoms) {
            const custom = snapshot.customs?.[key];
            if (!custom) continue;
            const ok = await applyCustomProvider(localCall, custom, localInstances.get(key) ?? null).catch(() => false);
            if (ok) {
              baseline[key] = cloudDigests[key];
              baselineDirty = true;
              pulled.push(key);
            }
          }
        }
      }
    }

    if (baselineDirty) {
      ledger.scopes[scopeKey] = { entries: baseline, updatedAt: now() };
      writeLedger(store, ledger);
    }
    if (pushed.length || pulled.length) {
      log(`provider-keys-sync: pushed=[${pushed.join(",")}] pulled=[${pulled.join(",")}]`);
    }
    return { synced: true, pushed, pulled };
  }

  const syncNow = (force = false) => {
    if (running) return running;
    running = run(force).catch((error) => {
      log(`provider-keys-sync failed: ${error?.message ?? error}`);
      return { synced: false, reason: "error" };
    }).finally(() => { running = null; });
    return running;
  };

  const watch = setTimer(() => { if (focused()) void syncNow(false); }, everyMs);
  watch.unref?.();

  return {
    syncNow,
    kick() { void syncNow(false); },
    switched() { void syncNow(true); },
    close() { closed = true; clearTimer(watch); },
  };
}
