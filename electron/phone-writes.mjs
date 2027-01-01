// Security invariant: everything a paired phone may change on its computer is listed in this file and nowhere else. The
// companion routes by it, the desktop's key save and the server's paired-device guards refuse by it, and the phone is
// sent the same lists (phoneWriteLists), so it offers exactly what this computer takes. A row here opens a write on
// every one of them at once; scripts/testing/phone-write-gates.test.ts lists what is open.

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const bool = (value) => typeof value === "boolean";
const text = (value) => typeof value === "string";
const onlyNull = (value) => value === null;
/** The desktop's own schema decides the value; the phone guard only names the field. */
const any = () => true;
const oneOf = (...choices) => (value) => choices.includes(value);
/** A name or id every bot reads (a voice, a model): the desktop's schema has no cap, so the phone's write gets one. */
const shortText = (value) => typeof value === "string" && value.length <= 200;
/** Exactly one `name: value` pair of strings: one OpenCode provider key per body, "" removing it. */
const onePair = (value) => isRecord(value) && Object.keys(value).length === 1 && Object.values(value).every(text);
const deciderJobs = (value) => isRecord(value) && Object.keys(value).length > 0
  && Object.entries(value).every(([job, on]) => ["roomRouting", "inboxTriage", "turnEffort", "meetingRouting"].includes(job) && bool(on));
/** null puts the desktop's default back; otherwise a whole number in the desktop schema's own bounds. */
const wholeOrNull = (min, max) => (value) => value === null || (Number.isSafeInteger(value) && value >= min && value <= max);
const MB = 1024 * 1024;
/** A provider and model for an image slot, or null for none: never an address or a key. */
const imageSlot = (value) => value === null || (isRecord(value) && Object.keys(value).every((field) => field === "provider" || field === "model"));
// Security: This computer is chosen at the desktop only, so New bot defaults from a phone never start a bot on it.
const botDefaults = (value) => isRecord(value) && Object.keys(value).every((part) => ["profile", "memory", "skills", "routines"].includes(part))
  && (value.profile === undefined || (isRecord(value.profile) && value.profile.computer !== "local"));

/** The settings a paired phone may write with `PUT /api/config`, as `section: { field: check }`, or `section: { value:
 * check }` for a setting that is one value. One body stays inside one `set`; a field outside its section's list refuses
 * the whole body. Security: `secret` marks a section that holds a key, which crosses Wi-Fi only encrypted, and `encrypted`
 * the fields that do too: `appWatch` lets a bot read an account by itself. */
export const PHONE_CONFIG = Object.freeze({
  profile: { set: "profile", fields: { avatarUrl: text, aboutMe: text, name: text, email: text } },
  privacy: { set: "switches", fields: { offTheGrid: bool, usageData: bool, dailyCheckin: bool } },
  features: {
    set: "switches",
    encrypted: ["appWatch"],
    fields: {
      skillBurger: bool, threadTabs: bool, teamLayout: bool, suggestedReplies: bool, automationCanvas: bool, skillsLibrary: bool, promotions: bool,
      // Learned skills and memory, as Settings › Memory and Skills set them.
      skillAuthoring: bool, skillReview: bool, skillReviewSteps: any, shareLearnedSkills: oneOf("off", "ask", "auto"), roomMemoryCapture: bool,
      continueAfterLimit: bool,
      suggestions: oneOf("off", "fewer", "normal", "more"), appWatch: oneOf("off", "on"),
    },
  },
  // `provider` only as null, which puts Automatic back: a choice reaches only an address the computer already holds.
  imageGen: { set: "media", fields: { primary: imageSlot, fallback: imageSlot, provider: onlyNull, maxPerTurn: any, complexity: any } },
  videoGen: { set: "media", fields: { provider: any, model: any, maxPerTurn: any, dailyUsd: any } },
  hindsight: { set: "hindsight", fields: { enabled: bool, replaceMemory: bool, bank: oneOf("perBot", "shared") } },
  // Settings › Bots: what every bot follows and starts with, and the workspace's limits.
  everyBotRules: { set: "workspace", value: text },
  newBots: { set: "workspace", fields: { effort: any } },
  newBotDefaults: { set: "workspace", value: botDefaults },
  rooms: { set: "workspace", fields: { turnTimeoutMinutes: any } },
  mcp: { set: "workspace", fields: { callTimeoutMinutes: any } },
  // Conversation cleanup deletes only finished threads' event-log files, never threads or transcripts.
  threads: { set: "workspace", fields: { maxConcurrentPerBot: any, eventLogRetentionDays: wholeOrNull(1, 3650), eventLogMaxBytes: wholeOrNull(MB / 4, 4096 * MB) } },
  attachmentsMaxBytes: { set: "workspace", value: wholeOrNull(256 * MB, 1024 * 1024 * MB) },
  cacheKeepWarm: { set: "workspace", fields: { enabled: bool, windowMinutes: any } },
  teammateSkills: { set: "workspace", value: oneOf("apply", "ask", "off", null) },
  // Security: `baseUrl` (a local voice server's address) stays on the computer; a provider reaches only an address the
  // computer already holds.
  tts: {
    set: "voice",
    fields: {
      provider: text, voice: shortText, model: shortText, fishModel: any, playbackRate: any, callPauseMs: any, everyReply: bool,
      hearWith: oneOf("device", "elevenlabs"), hearLanguage: any,
    },
  },
  // The backup model passes the desktop's own model check (checkedModelSelection) on the harness.
  automaticRecovery: { set: "recovery", fields: { enabled: bool, backup: isRecord } },
  // Security: the addresses (customBaseUrl, baseUrl, openrouterBaseUrl, workersAiBaseUrl) and the custom gateway's model
  // and protocol stay on the computer; a choice reaches only an address it already holds. "off" has no control on the
  // desktop either. deciderSavePatch has the last word.
  decider: { set: "decider", fields: {
    enabled: bool, provider: oneOf("jev", "openrouter", "custom"), openrouterModel: text, openrouterApi: oneOf("chat", "decisions"),
    workersAiAccountId: text, jobs: deciderJobs,
  } },
  // A key OpenCode reads by its env name: the desktop saves these through this same config write, and
  // mergeOpenCodeProviderKeys refuses a name it keeps for itself.
  opencodeGo: { set: "opencodeKeys", secret: true, fields: { providerKeys: onePair } },
  computerName: { set: "computer", value: (value) => text(value) && value.trim().length <= 63 },
});

/** The API keys a paired phone may save, by config path. `credential`: the desktop's credential:set name for it.
 * `with`: what may travel with the key, by type. `only`: the one save that takes it; absent, both the desktop's
 * credential store and a harness a phone reaches directly do. Keys are write-only: no read route returns one. */
export const PHONE_KEYS = Object.freeze({
  // Security: a Hindsight key goes to the desktop's credential store, never into a direct config write.
  "hindsight.key": { credential: "hindsightApiKey", only: "desktop" },
  "openai.key": { credential: "openaiApiKey" },
  "anthropic.key": { credential: "anthropicApiKey", with: { everyClaudeBot: "boolean" } },
  "openrouter.key": { credential: "openrouterApiKey" },
  "mistral.key": { credential: "mistralApiKey" },
  "minimax.key": { credential: "minimaxApiKey" },
  "cerebras.key": { credential: "cerebrasApiKey" },
  "groq.key": { credential: "groqApiKey" },
  "greenference.key": { credential: "greenferenceApiKey" },
  "modelgo.key": { credential: "modelgoApiKey" },
  "meta.key": { credential: "metaApiKey" },
  "xai.key": { credential: "xaiApiKey" },
  "deepseek.key": { credential: "deepseekApiKey" },
  "opencodeGo.apiKey": { credential: "opencodeGoApiKey" },
  "decider.key": { credential: "jevApiKey" },
  "decider.openrouterKey": { credential: "openrouterDeciderKey" },
  "decider.workersAiToken": { credential: "workersAiToken" },
  // The custom gateway's address is the one the computer saved; a phone never names one.
  "decider.customKey": { credential: "customDeciderKey" },
  // The X research and Postiz keys: the key only; Postiz's address stays as the desktop set it.
  "treg.key": { credential: "tregApiKey" },
  "postiz.key": { credential: "postizApiKey" },
  // Security: the address comes only with the key that goes there, so a saved key never follows an address a phone chose.
  "openaiCompat.key": { credential: "openaiCompatApiKey", with: { url: "string", model: "string" } },
  "tts.key": { credential: "ttsKey" },
  "tts.fishKey": { credential: "fishAudioKey" },
  "tts.geminiKey": { credential: "geminiTtsKey" },
  "tts.cartesiaKey": { credential: "cartesiaTtsKey" },
  "tts.murfKey": { credential: "murfTtsKey" },
  // The server binds a Live key to the endpoint the computer saved (keyFor); a phone never names one.
  "live.key": { credential: "openaiLiveKey" },
});

/** What any client session may set on a bot: how it looks and its reading state. */
export const CLIENT_BOT_FIELDS = Object.freeze([
  "unread", "pinned", "pinnedMessageId", "color", "mascotExpression", "mascotBody", "mascotFaceColor", "mascotBodyColor", "mascotMaterial",
  "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY", "sidebarHidden", "welcomed",
]);

/** What the owner's paired phone may set on a bot beyond CLIENT_BOT_FIELDS, each with the values it takes. */
export const PHONE_BOT_FIELDS = Object.freeze({
  hidden: any, approvalMode: any, acknowledgeLocalAuto: any, fallback: any, mcpServers: any, cwd: any, browser: any, recordBrowserSteps: any,
  xResearch: any, composio: any, connectorScopes: any,
  // Security: This computer hands a bot the desktop's own screen and keyboard, so it is chosen at the desktop only.
  computer: oneOf("cloud", "vm", "browser", "off"),
  cloudBackend: oneOf("box", "vps"),
  visibility: any, checkWork: any, memoryModel: any, cacheKeepWarm: any, maxThreads: any, mainThreadChoice: any,
  // A bot's access and permissions, as the owner sets them in its panel; the harness validates each value.
  connectorTools: any, toolsOff: any, phoneApps: any, teamFilesEdit: any, vpsAlias: any, autoStartVps: any,
  outbound: any, imageModelSelection: any, taskRouting: bool, taskRoutingTiers: any,
  // A bot's memory upkeep and whether it learns facts into About me.
  memoryUpkeep: bool, memoryLearnAboutMe: bool,
  voiceNotes: bool, voiceNoteEveryReply: (value) => value === null || bool(value), liveVoice: any, liveOverride: any,
  // Chief of Staff and the other departments it is in charge of (the Team map's lines): the bot route checks the names and
  // asks for acknowledgePeerScope before a Chief takes on a new department.
  chiefOfStaff: bool, managedSections: any, acknowledgePeerScope: any,
  // One of the browser profiles already set up on the computer, or null for the default.
  browserProfile: (value) => value === null || typeof value === "string",
  mayCallPhone: bool,
});

const KEYS_BY_SECTION = {};
for (const [path, row] of Object.entries(PHONE_KEYS)) {
  const [section, field] = path.split(".");
  (KEYS_BY_SECTION[section] ??= []).push({ path, field, ...row });
}

/** An address a phone may name for a key: https only, so the computer reaches no plain-http service on its own network
 * on a phone's word. */
export function isPhoneProviderUrl(url) {
  return typeof url === "string" && url.length <= 2048 && /^https:\/\/[^/\s@?#]+(?:\/[^\s?#]*)?$/i.test(url);
}

/** One section of a body as the key it sets, `{ path, credential, only, value, options }`, or null when it is anything
 * but one listed key with what may travel with it. */
function keyWrite(section, entry) {
  if (!Object.hasOwn(KEYS_BY_SECTION, section) || !isRecord(entry)) return null;
  const named = KEYS_BY_SECTION[section].filter((row) => Object.hasOwn(entry, row.field));
  if (named.length !== 1) return null;
  const { field, with: extras = {}, ...row } = named[0];
  const value = entry[field];
  if (typeof value !== "string") return null;
  const others = Object.entries(entry).filter(([name]) => name !== field);
  if (!others.every(([name, extra]) => Object.hasOwn(extras, name) && typeof extra === extras[name])) return null;
  if (entry.url !== undefined && !(value.trim() && isPhoneProviderUrl(entry.url))) return null;
  return { ...row, value, options: others.length ? Object.fromEntries(others) : undefined };
}

/** A phone's config body as the one credential:set call it stands for on the desktop, or null when it is anything but
 * one key the desktop's store takes from a phone. */
export function phoneKeyCredential(body) {
  if (!isRecord(body)) return null;
  const sections = Object.entries(body);
  const key = sections.length === 1 ? keyWrite(...sections[0]) : null;
  return key && key.only !== "harness" ? { name: key.credential, value: key.value, options: key.options } : null;
}

/** True when `body` sets only keys a harness takes straight from a phone. */
export function isPhoneKeyPatch(body) {
  if (!isRecord(body)) return false;
  const sections = Object.entries(body);
  return sections.length > 0 && sections.every(([section, entry]) => {
    const key = keyWrite(section, entry);
    return key !== null && key.only !== "desktop";
  });
}

function settingsPass(section, value) {
  if (!Object.hasOwn(PHONE_CONFIG, section)) return false;
  const { fields, value: check } = PHONE_CONFIG[section];
  if (check) return check(value);
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([field, given]) => Object.hasOwn(fields, field) && fields[field](given));
}

/** True when `body` sets only listed settings, each passing its check, all of one set. */
export function isPhoneSettingsPatch(body) {
  if (!isRecord(body)) return false;
  const sections = Object.entries(body);
  return sections.length > 0 && sections.every(([section, value]) => settingsPass(section, value))
    && new Set(sections.map(([section]) => PHONE_CONFIG[section].set)).size === 1;
}

/** Security: true when `body` may cross Wi-Fi in the clear: nothing but listed settings, none of them a key or
 * `encrypted`. The computer already answers a phone's reads with these values on the same connection (`GET /api/config`,
 * `/api/bot-defaults` and `/api/attachment-storage`). Who may write them is the paired phone's token, as for chats and
 * approvals there. */
export function isPlainPhoneSettings(body) {
  return isPhoneSettingsPatch(body) && !Object.entries(body).some(([section, value]) =>
    PHONE_CONFIG[section].secret || PHONE_CONFIG[section].encrypted?.some((field) => Object.hasOwn(value, field)));
}

/** Where the desktop's companion sends a phone's config body. To the harness, whose guard has the last word, when every
 * section is a settings section; a section that also holds a key goes there only as nothing but its listed settings.
 * Anything else goes to the desktop's key save, which refuses what is not one key. */
export function phoneConfigGoesToHarness(body) {
  const sections = Object.keys(body);
  return sections.length > 0 && sections.every((section) =>
    Object.hasOwn(PHONE_CONFIG, section) && (!Object.hasOwn(KEYS_BY_SECTION, section) || settingsPass(section, body[section])));
}

const PHONE_BOT_FIELD_NAMES = new Set([...CLIENT_BOT_FIELDS, ...Object.keys(PHONE_BOT_FIELDS)]);

/** The first thing in a bot patch the owner's paired phone may not set: a listed field with a value it does not take,
 * else a field that is not listed; "body" when it is no object; null when there is none. */
export function phoneBotPatchViolation(body) {
  if (!isRecord(body)) return "body";
  const narrowed = Object.entries(PHONE_BOT_FIELDS).find(([field, takes]) => {
    const value = body[field];
    return value !== undefined && !takes(value);
  })?.[0];
  return narrowed ?? Object.keys(body).find((field) => !PHONE_BOT_FIELD_NAMES.has(field)) ?? null;
}

/** The lists a phone is sent with the companion's endpoints. `desktopSave`: keys go to the desktop's credential store;
 * without it they go straight to the harness. */
export function phoneWriteLists(desktopSave) {
  const refused = desktopSave ? "harness" : "desktop";
  return {
    configPaths: Object.entries(PHONE_CONFIG).flatMap(([section, { fields }]) => fields ? Object.keys(fields).map((field) => `${section}.${field}`) : [section]),
    keyKinds: Object.entries(PHONE_KEYS).filter(([, row]) => row.only !== refused).map(([path]) => path),
    botFields: [...PHONE_BOT_FIELD_NAMES],
  };
}
