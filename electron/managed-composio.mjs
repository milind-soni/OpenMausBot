import { createBackoff, SESSION_RETRY_MS } from "./cloud-cadence.mjs";
import { retryAfterSeconds } from "./cloud-signin.mjs";

const TOKEN = /^[0-9a-f]{64}$/;
/** The least time between two registrations, however often a window comes to the front or a bot wants an app. */
const PROMPT_GAP_MS = 15_000;

/** OpenMausBot's connected-apps service (cloudflare/composio-broker): the packaged desktop app and a Cloud home use it. */
export const DEFAULT_MANAGED_COMPOSIO_BROKER_URL = "https://mcp.mausbot.com";
/** Where the same Worker and database answered before mcp.mausbot.com, and still answer for desktops released then. */
const EARLIER_MANAGED_COMPOSIO_BROKER_URLS = ["https://openmausbot-composio.milindsoni201.workers.dev"];

/** Security: a token goes only to the service that issued it; the service's own addresses are one service. */
export function sameManagedComposioBroker(issuedBy, current) {
  const issued = normalizeManagedComposioBrokerUrl(issuedBy);
  const now = normalizeManagedComposioBrokerUrl(current);
  if (!issued || !now) return false;
  const service = (url) => (EARLIER_MANAGED_COMPOSIO_BROKER_URLS.includes(url) ? DEFAULT_MANAGED_COMPOSIO_BROKER_URL : url);
  return service(issued) === service(now);
}

/** OMB_COMPOSIO_BROKER=off: nothing reaches the managed service, whatever else is set. */
export function managedComposioBrokerOff(environment = process.env) {
  return /^(off|0|false|no)$/i.test(environment.OMB_COMPOSIO_BROKER?.trim() ?? "");
}

export function ownComposioKey(credentials, environment = process.env) {
  const saved = credentials?.composioApiKey;
  return Boolean((typeof saved === "string" && saved.trim()) || environment.COMPOSIO_API_KEY?.trim());
}

/** An explicit URL wins; otherwise the default, only for a shipped build, so development and tests never register. */
export function managedComposioBrokerUrl(configured, shipped) {
  if (managedComposioBrokerOff()) return "";
  const explicit = typeof configured === "string" ? configured.trim() : "";
  return normalizeManagedComposioBrokerUrl(explicit || (shipped ? DEFAULT_MANAGED_COMPOSIO_BROKER_URL : ""));
}

export function normalizeManagedComposioBrokerUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return "";
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return "";
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function managedComposioAccess(brokerUrl, credentials) {
  if (managedComposioBrokerOff()) return null;
  const url = normalizeManagedComposioBrokerUrl(brokerUrl);
  const token = credentials?.composioBrokerToken;
  if (!url || !TOKEN.test(token ?? "")) return null;
  return { url, token };
}

export function managedComposioChildEnvironment(brokerUrl, credentials, environment) {
  const next = { ...environment };
  delete next.OMB_COMPOSIO_BROKER_URL;
  delete next.OMB_COMPOSIO_BROKER_TOKEN;
  if (managedComposioBrokerOff()) return next;
  const url = normalizeManagedComposioBrokerUrl(brokerUrl);
  if (url) next.OMB_COMPOSIO_BROKER_URL = url;
  const access = managedComposioAccess(brokerUrl, credentials);
  if (access) next.OMB_COMPOSIO_BROKER_TOKEN = access.token;
  return next;
}

export async function ensureManagedComposioCredentials({
  brokerUrl,
  credentials,
  fetchImpl = globalThis.fetch,
  saveCredentials,
  log = () => {},
  onFailure = () => {},
  timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds),
  existingCredentialTimeoutMs = 8_000,
  registrationTimeoutMs = 15_000,
}) {
  if (managedComposioBrokerOff()) return credentials;
  const url = normalizeManagedComposioBrokerUrl(brokerUrl);
  if (!url) {
    if (brokerUrl) log("connected-apps broker URL rejected: HTTPS or a loopback HTTP URL is required");
    return credentials;
  }
  if (TOKEN.test(credentials.composioBrokerToken ?? "")) {
    try {
      const check = await fetchImpl(`${url}/v1/me`, {
        headers: { authorization: `Bearer ${credentials.composioBrokerToken}`, connection: "close" },
        redirect: "error",
        signal: timeoutSignal(existingCredentialTimeoutMs),
      });
      if (check.ok) return credentials;
      // Only a definitive auth failure rotates the credential, so an outage never strands authorized accounts.
      if (check.status !== 401) return credentials;
      delete credentials.composioBrokerToken;
      delete credentials.composioInstallationId;
    } catch {
      return credentials;
    }
  }
  try {
    const response = await fetchImpl(`${url}/v1/installations`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: "{}",
      redirect: "error",
      signal: timeoutSignal(registrationTimeoutMs),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(new Error(body?.error || `HTTP ${response.status}`), { status: response.status, retryAfter: retryAfterSeconds(response.headers) });
    }
    if (!TOKEN.test(body?.token ?? "") || typeof body?.installationId !== "string") {
      throw new Error("the connected-apps service returned invalid credentials");
    }
    credentials.composioBrokerToken = body.token;
    credentials.composioInstallationId = body.installationId;
    await saveCredentials(credentials);
    log("connected-apps installation registered");
  } catch (error) {
    log(`connected-apps registration failed: ${error?.message ?? error}`);
    onFailure(error);
  }
  return credentials;
}

/** A 4xx is the service's own no to this installation; no answer, a 5xx and a rate limit pass by themselves. */
const passes = ({ status }) => status === undefined || status >= 500 || [408, 425, 429].includes(status);

export function createManagedComposioRegistration({ brokerUrl, readCredentials, updateCredentials, changed, fetchImpl, log = () => {} }) {
  // The wall clock can jump when a computer that started offline gets its time from the network.
  const now = () => performance.now();
  const backoff = createBackoff({ steps: SESSION_RETRY_MS, now });
  let inflight = null;
  let timer = null;
  let trying = false;
  let prompted = false;
  let soonest = 0;

  const tryAt = (at) => {
    clearTimeout(timer);
    timer = setTimeout(() => void attempt(), Math.max(1, at - now()));
    timer.unref?.();
  };

  const register = async () => {
    const held = readCredentials();
    if (ownComposioKey(held)) return null;
    let failure = null;
    const next = await ensureManagedComposioCredentials({
      brokerUrl: brokerUrl(), credentials: { ...held }, fetchImpl, saveCredentials: () => {}, log, onFailure: (error) => { failure = error; },
    });
    if (next.composioBrokerToken !== held.composioBrokerToken) {
      const { composioBrokerToken, composioInstallationId } = next;
      await updateCredentials((current) => ({ ...current, composioBrokerToken, composioInstallationId }));
    }
    return failure;
  };

  const attempt = () => {
    clearTimeout(timer);
    prompted = false;
    inflight ??= register().then((failure) => {
      trying = failure !== null && passes(failure);
      if (!trying) return backoff.ok();
      const until = backoff.failed(failure);
      soonest = failure.status === 429 || failure.retryAfter ? until : Math.min(until, now() + PROMPT_GAP_MS);
      tryAt(prompted ? soonest : until);
    }, (error) => {
      // Registering again after a failed save would leave one more installation behind each time.
      trying = false;
      log(`connected-apps registration could not be saved: ${error?.message ?? error}`);
    }).finally(() => {
      inflight = null;
      changed();
    });
    return inflight;
  };

  const retryNow = () => {
    prompted = true;
    if (trying && !inflight) tryAt(soonest);
  };

  return {
    start() {
      if (!brokerUrl()) return Promise.resolve();
      trying = true;
      changed();
      return attempt();
    },
    retryNow,
    receive(message) {
      if (message?.type !== "openmausbot:connected-apps-wanted") return false;
      retryNow();
      return true;
    },
    trying: () => trying,
  };
}
