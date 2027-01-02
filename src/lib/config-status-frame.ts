import type { ConfigStatus } from "@/state/config-status";

// A setting left out here is wiped from state.config whenever a config frame lands.
export type ConfigStatusFrame = Pick<
  ConfigStatus,
  "awakeLimit" | "pausedBots" | "pausedByPerson" | "heldBots" | "xai" | "mistral" | "minimax" | "cerebras" | "groq" | "greenference" | "modelgo" | "meta" | "deepseek" | "xResearch" | "treg" | "postiz" | "hindsight" | "anthropic" | "openai" | "openrouter" | "openaiCompat" | "fleet" | "composio" | "box" | "vps" | "rooms" | "mcp" | "threads" | "threadTitles" | "taskRoutingDefaults" | "automaticRecovery" | "cacheKeepWarm" | "teammateSkills" | "disabledEngines" | "disabledEnginesEnv" | "localVm" | "opencodeGo" | "tts" | "decider" | "helpers" | "imageGen" | "videoGen" | "live" | "savedKeys" | "profile" | "ownProfile" | "everyBotRules" | "language" | "features" | "onboarding" | "browserEngine" | "browserProfiles" | "edition" | "budgets" | "billing" | "managedPolicy" | "cloudHome" | "hostedWorkspace" | "mcpLink" | "team" | "teamRules" | "workspaceBanner" | "toolGroups" | "privacy" | "customers"
>;

/** What the server says about the place itself. Its frames carry them as GET /api/config does, one left out meaning
 * unset (planTurns off Starter, routinesUnreadable once the routines read again); a frame with none of them (an older
 * server's) says nothing about them. */
const PLACE_FIELDS = ["computerName", "newBots", "reliedOnEngines", "signIn", "membership", "cloudStarter", "cloudPlan", "cloudTrial", "waitingForRoom", "planTurns", "decisions", "safetyFloor", "routinesUnreadable", "botLimit", "teamLimit"];

function placeFields(frame: object, held: ConfigStatus | null | undefined): Partial<ConfigStatus> {
  const carried = PLACE_FIELDS.some((field) => field in frame);
  const source = (carried ? frame : held ?? {}) as Record<string, unknown>;
  return Object.fromEntries(PLACE_FIELDS.flatMap((field) => source[field] === undefined ? [] : [[field, source[field]]]));
}

/** `held`: the config the store holds now, which keeps the place fields a frame without them says nothing about. */
export function configStatusFromFrame(frame: ConfigStatusFrame, held?: ConfigStatus | null): ConfigStatus {
  return {
    ...placeFields(frame, held),
    xai: frame.xai,
    mistral: frame.mistral, minimax: frame.minimax,
    cerebras: frame.cerebras,
    groq: frame.groq, greenference: frame.greenference, modelgo: frame.modelgo, deepseek: frame.deepseek,
    meta: frame.meta, xResearch: frame.xResearch, treg: frame.treg, postiz: frame.postiz, hindsight: frame.hindsight,
    anthropic: frame.anthropic,
    openai: frame.openai,
    openrouter: frame.openrouter,
    openaiCompat: frame.openaiCompat,
    fleet: frame.fleet, toolGroups: frame.toolGroups,
    composio: frame.composio,
    box: frame.box,
    vps: frame.vps,
    rooms: frame.rooms,
    mcp: frame.mcp,
    threads: frame.threads,
    threadTitles: frame.threadTitles ?? held?.threadTitles,
    automaticRecovery: frame.automaticRecovery,
    taskRoutingDefaults: frame.taskRoutingDefaults,
    cacheKeepWarm: frame.cacheKeepWarm,
    teammateSkills: frame.teammateSkills,
    disabledEngines: frame.disabledEngines ?? held?.disabledEngines,
    disabledEnginesEnv: frame.disabledEnginesEnv ?? held?.disabledEnginesEnv,
    localVm: frame.localVm,
    opencodeGo: frame.opencodeGo,
    tts: frame.tts,
    decider: frame.decider, helpers: frame.helpers,
    imageGen: frame.imageGen,
    videoGen: frame.videoGen,
    live: frame.live, savedKeys: frame.savedKeys,
    profile: frame.profile, everyBotRules: frame.everyBotRules,
    language: frame.language,
    features: frame.features,
    onboarding: frame.onboarding,
    browserEngine: frame.browserEngine,
    browserProfiles: frame.browserProfiles,
    edition: frame.edition,
    budgets: frame.budgets,
    billing: frame.billing,
    managedPolicy: frame.managedPolicy,
    privacy: frame.privacy,
    ...(frame.pausedByPerson ? { pausedByPerson: frame.pausedByPerson } : {}), ...(frame.heldBots ? { heldBots: frame.heldBots } : {}),
    ...(frame.cloudHome ? { cloudHome: true } : {}), ...(frame.customers ? { customers: true as const } : {}), ...(frame.hostedWorkspace ? { hostedWorkspace: true } : {}), ...(frame.mcpLink ? { mcpLink: true as const } : {}), ...(frame.ownProfile ? { ownProfile: true as const } : {}), ...(frame.team ? { team: frame.team } : {}), ...(frame.teamRules ? { teamRules: frame.teamRules } : {}), ...(frame.awakeLimit !== undefined ? { awakeLimit: frame.awakeLimit } : {}), ...(frame.pausedBots ? { pausedBots: frame.pausedBots } : {}), ...(frame.workspaceBanner ? { workspaceBanner: frame.workspaceBanner } : {}),
  };
}
