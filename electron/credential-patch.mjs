import nativeText from "./native-text.cjs";
import { phoneKeyCredential } from "./phone-writes.mjs";

export { phoneKeyCredential };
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
  // A phone names the server with the key that goes there; the desktop sends the key alone.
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
  sttApiKey: (value, options) => ({ tts: { sttKey: value, ...(options?.sttBaseUrl ? { sttBaseUrl: options.sttBaseUrl } : {}) } }),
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
