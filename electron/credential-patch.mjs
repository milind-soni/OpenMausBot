import nativeText from "./native-text.cjs";
export const CREDENTIAL_PATCH = {
  openaiApiKey: (value) => ({ openai: { key: value } }),
  // everyClaudeBot travels with the key, so no moment exists where a first key moves every signed-in Claude bot onto API billing.
  anthropicApiKey: (value, options) => ({ anthropic: { key: value, ...(options?.everyClaudeBot === false ? { everyClaudeBot: false } : {}) } }),
  openrouterApiKey: (value) => ({ openrouter: { key: value } }),
  mistralApiKey: (value) => ({ mistral: { key: value } }),
  minimaxApiKey: (value) => ({ minimax: { key: value } }),
  cerebrasApiKey: (value) => ({ cerebras: { key: value } }),
  groqApiKey: (value) => ({ groq: { key: value } }),
  greenferenceApiKey: (value) => ({ greenference: { key: value } }),
  modelgoApiKey: (value) => ({ modelgo: { key: value } }),
  metaApiKey: (value) => ({ meta: { key: value } }),
  deepseekApiKey: (value) => ({ deepseek: { key: value } }),
  // A phone names the server with the key that goes there (phoneKeyCredential checks it); the desktop sends the key alone.
  openaiCompatApiKey: (value, options) => ({ openaiCompat: {
    key: value,
    ...(typeof options?.url === "string" ? { url: options.url } : {}),
    ...(typeof options?.model === "string" ? { model: options.model } : {}),
  } }),
  composioApiKey: (value) => ({ composio: { apiKey: value } }),
  xaiApiKey: (value) => ({ xai: { key: value } }),
  boxToken: (value) => ({ box: { token: value } }),
  opencodeGoApiKey: (value) => ({ opencodeGo: { apiKey: value } }),
  ttsKey: (value) => ({ tts: { key: value } }),
  fishAudioKey: (value) => ({ tts: { fishKey: value } }),
  geminiTtsKey: (value) => ({ tts: { geminiKey: value } }),
  cartesiaTtsKey: (value) => ({ tts: { cartesiaKey: value } }),
  jevApiKey: (value) => ({ decider: { key: value } }),
  openrouterDeciderKey: (value) => ({ decider: { openrouterKey: value } }),
  workersAiToken: (value) => ({ decider: { workersAiToken: value } }),
  customDeciderKey: (value) => ({ decider: { customKey: value } }),
  openaiImageApiKey: (value) => ({ imageGen: { key: value } }),
  customImageApiKey: (value) => ({ imageGen: { customApiKey: value } }),
  geminiImageApiKey: (value) => ({ imageGen: { geminiKey: value } }),
  openaiLiveKey: (value) => ({ live: { key: value } }),
  tregApiKey: (value) => ({ treg: { key: value } }),
  postizApiKey: (value) => ({ postiz: { key: value } }),
  hindsightApiKey: (value) => ({ hindsight: { key: value } }),
};

/** The providers a paired phone may set a key for, by credential name. DeepSeek and OpenCode Go keys save unchecked, as
 * the desktop saves them. Mirrors isPhoneKeyPatch in server/provider-key-check.ts, which guards a phone that reaches the
 * harness directly: this save reaches it as the desktop, so the checks must be made here. */
const PHONE_KEY_CREDENTIALS = Object.freeze({
  // Hindsight keys from phones must use the desktop credential store, never a direct config write.
  hindsight: "hindsightApiKey",
  openai: "openaiApiKey",
  anthropic: "anthropicApiKey",
  openrouter: "openrouterApiKey",
  mistral: "mistralApiKey",
  cerebras: "cerebrasApiKey",
  groq: "groqApiKey",
  greenference: "greenferenceApiKey",
  modelgo: "modelgoApiKey",
  meta: "metaApiKey",
  xai: "xaiApiKey",
  deepseek: "deepseekApiKey",
  minimax: "minimaxApiKey",
  opencodeGo: "opencodeGoApiKey",
  openaiCompat: "openaiCompatApiKey",
});

/** The fields each provider's entry may carry, and their types; the key's own field comes first. */
const PHONE_KEY_FIELDS = Object.freeze({
  anthropic: { key: "string", everyClaudeBot: "boolean" },
  opencodeGo: { apiKey: "string" },
  openaiCompat: { key: "string", url: "string", model: "string" },
});

/** An address a phone may name for a key: https only, so the computer reaches no plain-http service on its own network on
 * a phone's word. The same rule as isPhoneProviderUrl in server/provider-key-check.ts. */
export function isPhoneProviderUrl(url) {
  return typeof url === "string" && url.length <= 2048 && /^https:\/\/[^/\s@?#]+(?:\/[^\s?#]*)?$/i.test(url);
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** A phone's `PUT /api/config` body as the one credential:set call it stands for, or null when it is anything but one
 * provider's key. An OpenAI-compatible server's address comes only with the key that goes there, so a saved key never
 * follows an address a phone chose. */
export function phoneKeyCredential(patch) {
  if (!isRecord(patch)) return null;
  const providers = Object.keys(patch);
  if (providers.length !== 1 || !Object.hasOwn(PHONE_KEY_CREDENTIALS, providers[0])) return null;
  const provider = providers[0];
  const entry = patch[provider];
  const fields = Object.hasOwn(PHONE_KEY_FIELDS, provider) ? PHONE_KEY_FIELDS[provider] : { key: "string" };
  const keyField = Object.keys(fields)[0];
  if (!isRecord(entry) || !Object.hasOwn(entry, keyField) || typeof entry[keyField] !== "string") return null;
  if (!Object.entries(entry).every(([field, value]) => Object.hasOwn(fields, field) && typeof value === fields[field])) return null;
  if (Object.hasOwn(entry, "url") && !(entry[keyField].trim() && isPhoneProviderUrl(entry.url))) return null;
  const options = Object.fromEntries(Object.entries(entry).filter(([field]) => field !== keyField));
  return {
    name: PHONE_KEY_CREDENTIALS[provider],
    value: entry[keyField],
    options: Object.keys(options).length ? options : undefined,
  };
}

/** The desktop's credential save has two callers: its own Settings (credential:set) and a paired phone's key, which takes
 * the same save so it persists, and clears, exactly like one set here. The phone saver resolves `{ status, body }`. */
export function serveCredentialSaves({ ipcMain, localOnly, setPhoneSaver, save }) {
  ipcMain.handle("credential:set", localOnly("credential:set", (_event, name, value, options) => save(name, value, options)));
  setPhoneSaver(async (patch) => {
    const credential = phoneKeyCredential(patch);
    if (!credential) return { status: 403, body: { error: "From a phone, only API keys can be changed. Change other settings on your computer." } };
    try {
      return { status: 200, body: await save(credential.name, credential.value, credential.options) };
    } catch (error) {
      return { status: Number.isInteger(error?.status) ? error.status : 503, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  });
}

const DECIDER_ERRORS = Object.freeze({
  "serverError.decider.accountRequired": "native.decider.accountRequired",
  "serverError.decider.jevRejected": "native.decider.jevRejected",
  "serverError.decider.workersRejected": "native.decider.workersRejected",
  "serverError.decider.routerRejected": "native.decider.routerRejected",
});

/** Electron 43's ipcMain.handle sends a thrown error to the page as its toString(), so a key the provider refused travels as its name. */
export function credentialSaveError(status, body, t = nativeText.englishText.t) {
  const key = Object.hasOwn(DECIDER_ERRORS, body?.errorKey) ? DECIDER_ERRORS[body.errorKey] : undefined;
  const message = key && body?.error === nativeText.englishText.t(key) ? t(key) : body?.error;
  const error = new Error(message || `Could not save credential (HTTP ${status})`);
  if (body?.code === "key_rejected") error.name = "KeyRejected";
  error.status = status;
  return error;
}
