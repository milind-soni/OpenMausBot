import { ONBOARDING_CLOUD_HINT, WELCOME_VERSION } from "../../electron/onboarding-record.mjs";
import { freeFallback, rankAis, type AiTestState, type RankableAi } from "../../shared/ai-ranking";

export interface OnboardingStatus {
  completedAt: string;
  version: number;
  reelSeen: boolean;
  hintsSeen: string[];
  firstTurnAt?: string;
}

export { ONBOARDING_CLOUD_HINT, WELCOME_VERSION };

export const EMPTY_ONBOARDING: OnboardingStatus = {
  completedAt: "",
  version: 0,
  reelSeen: false,
  hintsSeen: [],
};

export interface WelcomeViewer {
  hosted: boolean;
  canSave: boolean;
  cloudHome?: boolean;
  /** On a Team Cloud: the person's role there (owner, admin, member). */
  teamRole?: string;
  /** On a Team Cloud: its own name, which the app calls it by. */
  teamName?: string;
}

export const LOCAL_VIEWER: WelcomeViewer = { hosted: false, canSave: true };

export function hostedMember(viewer: WelcomeViewer | null): boolean {
  return Boolean(viewer?.hosted && !viewer.canSave);
}

export function spotlightsQuiet(viewer: WelcomeViewer | null): boolean {
  return viewer === null || hostedMember(viewer);
}

export function welcomeViewer(session: unknown): WelcomeViewer {
  const record = session && typeof session === "object" ? (session as { hosted?: unknown; scopes?: unknown; cloudHome?: unknown; team?: { role?: unknown; name?: unknown } | null }) : {};
  const teamRole = record.team?.role, teamName = record.team?.name;
  return {
    hosted: record.hosted === true,
    canSave: Array.isArray(record.scopes) ? record.scopes.includes("admin") : true,
    ...(record.cloudHome === true ? { cloudHome: true } : {}),
    ...(typeof teamRole === "string" ? { teamRole } : {}),
    ...(typeof teamName === "string" && teamName.trim() ? { teamName: teamName.trim() } : {}),
  };
}

/** Whose setup a Cloud's welcome and setup list are: whoever can change the Cloud, and on a team its Owner alone. */
export function setsUpCloud(viewer: WelcomeViewer | null): boolean {
  return Boolean(viewer?.cloudHome && viewer.canSave && (viewer.teamRole === undefined || viewer.teamRole === "owner"));
}

export function welcomeDue(
  config: { onboarding?: OnboardingStatus } | null | undefined,
  options: { remoteClient: boolean; legacyDone: boolean; hosted?: boolean; canSave?: boolean; cloudHome?: boolean },
): boolean {
  if (options.remoteClient || options.cloudHome) return false;
  if (options.canSave === false) return false;
  if (options.hosted && options.canSave !== true) return false;
  if (!config) return false;
  const record = config.onboarding ?? EMPTY_ONBOARDING;
  if (record.completedAt && record.version >= WELCOME_VERSION) return false;
  if (!record.completedAt && options.legacyDone) return false;
  return true;
}

export function completionPatch(now: Date = new Date()): { onboarding: { completedAt: string; version: number } } {
  return { onboarding: { completedAt: now.toISOString(), version: WELCOME_VERSION } };
}

/** Kept by an install whose first run ended by meeting its Chief of Staff: its first conversation stays quiet (no
 * corner notices until a reply, no spotlights). */
export const MET_CHIEF_HINT = "met-chief-v1";

/** The first run's record: done, marked as the one that met the Chief (MET_CHIEF_HINT), and holding `also`. */
export function firstRunPatch(
  record: OnboardingStatus | undefined,
  now: Date = new Date(),
  also: readonly string[] = [],
): { onboarding: { completedAt: string; version: number; hintsSeen?: string[] } } {
  const have = record?.hintsSeen ?? [];
  const added = [MET_CHIEF_HINT, ...also].filter((hint, index, all) => !have.includes(hint) && all.indexOf(hint) === index);
  return { onboarding: { ...completionPatch(now).onboarding, ...(added.length ? { hintsSeen: [...have, ...added] } : {}) } };
}

export function hintSeen(record: OnboardingStatus | undefined, id: string): boolean {
  return (record?.hintsSeen ?? []).includes(id);
}

export function hintSeenPatch(
  record: OnboardingStatus | undefined,
  id: string,
): { onboarding: { hintsSeen: string[] } } | null {
  if (hintSeen(record, id)) return null;
  return { onboarding: { hintsSeen: [...(record?.hintsSeen ?? []), id] } };
}

export function onboardingCloudOffered(record: OnboardingStatus | undefined): boolean {
  return hintSeen(record, ONBOARDING_CLOUD_HINT);
}

let welcomeShown = 0;
/** The welcome flow is on screen (WelcomeFlow, until it closes): a Cloud sheet over it never switches the window away. */
export function showWelcome(): () => void {
  welcomeShown++;
  let gone = false;
  return () => { if (!gone) { gone = true; welcomeShown--; } };
}
export function welcomeOnScreen(): boolean {
  return welcomeShown > 0;
}

const WELCOME_FINISHED_KEY = "omb.onboarding.welcomeFinished";
/** The first-run welcome ended in this app session (never a replay): the full-screen Cloud Pro popup waits for a later
 * launch rather than following it. Kept for the window's session, so a reload counts as the same launch. */
// Where browser storage is blocked, this page's memory stands in for it.
let welcomeFinishedRemembered = false;
export function markWelcomeFinished(): void {
  try {
    sessionStorage.setItem(WELCOME_FINISHED_KEY, "1");
  } catch {
    welcomeFinishedRemembered = true;
  }
}
export function welcomeFinishedThisLaunch(): boolean {
  try {
    return sessionStorage.getItem(WELCOME_FINISHED_KEY) === "1";
  } catch {
    return welcomeFinishedRemembered;
  }
}

export const GOAL_DEFERRED = "first-goal-later";
export const GOAL_FINISHED = "first-goal-done";

const GOAL_STARTED_KEY = "omb.onboarding.goalStarted";
let startedGoal = false;

export function markGoalStarted(): void {
  startedGoal = true;
  try { sessionStorage.setItem(GOAL_STARTED_KEY, "1"); } catch {}
}

export function goalStartedThisLaunch(): boolean {
  try { return sessionStorage.getItem(GOAL_STARTED_KEY) === "1"; } catch { return startedGoal; }
}

export const DEFAULT_ADMIN_ORIGIN = "https://admin.openmausbot.com";

export function organisationSignIn<Bridge>(
  ogb: { organization?: Bridge; remoteClient?: { active?: boolean } } | undefined,
  options: { hosted: boolean },
): Bridge | undefined {
  if (options.hosted || !ogb || ogb.remoteClient?.active === true) return undefined;
  return ogb.organization;
}

export function companyModelCount(state: { providers?: Array<{ configured: boolean; models: string[] }> } | null): number {
  return (state?.providers ?? []).reduce((total, provider) => total + (provider.configured ? provider.models.length : 0), 0);
}

interface AiChoice {
  driverKind: string;
  access?: string;
  readOnly?: boolean;
  snapshot?: { freeFallback?: boolean };
}

/** The one way the welcome recommends to connect an AI, in the new-bot default's own order (shared/ai-ranking.ts: a Claude
 * account first, then a ChatGPT plan), and every other way. */
export function aiChoices<Instance extends AiChoice>(instances: readonly Instance[]): { recommended?: Instance; others: Instance[] } {
  const plan = (instance: Instance) => !instance.readOnly && instance.access !== "api" && instance.access !== "custom";
  const recommended = rankAis(instances.filter(plan))[0] ?? instances.find((instance) => !instance.readOnly);
  return { recommended, others: instances.filter((instance) => instance !== recommended) };
}

export type FirstAiKind = "claude" | "chatgpt" | "opencode";

interface FirstAi extends AiChoice {
  authentication?: { method?: string };
  snapshot?: { freeFallback?: boolean; authenticationUnavailableReason?: string };
}

const FIRST_AIS: ReadonlyArray<[FirstAiKind, string]> = [["claude", "claudeAgent"], ["chatgpt", "codex"], ["opencode", "opencodeGo"]];

/** The welcome's three first ways to connect an AI, in this order: a Claude account, a ChatGPT account through Codex and
 * OpenCode. Each is the provider's own sign-in that can work here: one already `ready` first, then ChatGPT's plan sign-in
 * in the browser, else the first listed (on a Cloud, which refuses the plan sign-in, Codex's own). */
export function firstAis<Instance extends FirstAi>(
  instances: readonly Instance[],
  ready: (instance: Instance) => boolean = () => false,
): Array<{ kind: FirstAiKind; instance: Instance }> {
  const own = instances.filter((instance) => !instance.readOnly && instance.access !== "api" && instance.access !== "custom"
    && !instance.snapshot?.authenticationUnavailableReason);
  return FIRST_AIS.flatMap(([kind, driverKind]) => {
    const group = own.filter((instance) => instance.driverKind === driverKind);
    const instance = group.find(ready) ?? group.find((candidate) => candidate.authentication?.method === "browser-pkce") ?? group[0];
    return instance ? [{ kind, instance }] : [];
  });
}

/** OpenCode's free models need no account, so its setup keeps its own words instead of the plain sign-in line. */
export function signInFollows(instance: SignInStep & { driverKind: string }): boolean {
  return plainSignIn(instance) && instance.driverKind !== "opencodeGo";
}

/** The AI the welcome's Connect an AI step stands on: the best ready AI (the same ranking) that isn't OpenCode's free
 * backup unless the person `chose` it on the welcome, passing over one whose test message got no answer. An AI not
 * tested yet is `testing`; none ready is null. */
export function welcomeAi<Instance extends RankableAi>(
  instances: readonly Instance[],
  ready: (instance: Instance) => boolean,
  test: (instance: Instance) => AiTestState | undefined,
  chose: (instance: Instance) => boolean = () => false,
): { instance: Instance; state: AiTestState } | null {
  let silent: Instance | undefined;
  for (const instance of rankAis(instances.filter((candidate) => ready(candidate) && (!freeFallback(candidate) || chose(candidate))))) {
    const state = test(instance) ?? "testing";
    if (state !== "failed") return { instance, state };
    silent ??= instance;
  }
  return silent ? { instance: silent, state: "failed" } : null;
}

/** It answered its test, or has no way to be tested and is trusted as before. */
export function aiWorks(found: { state: AiTestState } | null): boolean {
  return found?.state === "passed" || found?.state === "untestable";
}

interface SignInStep {
  snapshot: { state: string; authenticated?: boolean };
  authentication?: unknown;
  install?: { server?: unknown; managed?: unknown };
}

/** Whether the welcome's plain sign-in line fits this setup: a sign-in on the provider's own website, or a setup the app
 * does by itself before one. A step finished in Terminal keeps the setup's own instructions. */
export function plainSignIn(instance: SignInStep): boolean {
  return instance.snapshot.state === "available" && instance.snapshot.authenticated === false
    ? Boolean(instance.authentication)
    : Boolean(instance.install?.server || instance.install?.managed);
}

/** A status check that could not finish (`busy`, a starved machine) says nothing about whether an engine is there: it never
 * counts as missing. The status the server keeps when a check could not finish (`unverified`) is available already. */
export function engineMaybeThere(instance: { snapshot: { state: string; busy?: true } }): boolean {
  return instance.snapshot.state === "available" || instance.snapshot.busy === true;
}

type EngineRow = { instanceId: string; snapshot: { state: string; busy?: true; unverified?: true; authenticated?: boolean } };

/** Engines seen available since this page loaded. */
const workedThisSession = new Set<string>();
/** A fresh page, as a new load starts (tests). */
export const forgetWorkedEngines = (): void => workedThisSession.clear();

/** Notes the engines available now (by a check that answered); true for one that was available earlier since this page
 * loaded and has not since been found missing. A setup page never replaces a working engine whose later check could not
 * finish: the app's usual waiting view stays while the server checks it again. */
export function workedEarlier(instance: EngineRow, worked: Set<string> = workedThisSession): boolean {
  if (instance.snapshot.state === "available" && instance.snapshot.unverified !== true) worked.add(instance.instanceId);
  // A check that answered "not there" is a real loss: the setup page may show again.
  else if (instance.snapshot.state !== "available" && instance.snapshot.busy !== true) worked.delete(instance.instanceId);
  return worked.has(instance.instanceId);
}

/** The "no AI connected" setup page: engines are known and none is there, by checks that answered, and none of them
 * worked earlier since this page loaded. */
export function noEnginesDue(state: { connected: boolean; instances: ReadonlyArray<EngineRow> }, worked: Set<string> = workedThisSession): boolean {
  // Ids repeat across places: what worked is forgotten whenever the live connection drops, as it does on a switch.
  if (!state.connected) worked.clear();
  const earlier = state.instances.filter((instance) => workedEarlier(instance, worked));
  return state.connected && state.instances.length > 0 && !state.instances.some(engineMaybeThere) && earlier.length === 0;
}

/** Credit that comes back by itself keeps the chats on screen: each failed turn there offers the sign-in. */
export function cloudSignInDue<Instance extends { creditReturns?: boolean }>(
  viewer: WelcomeViewer | null,
  state: { connected: boolean; instances: readonly Instance[] },
  ready: (instance: Instance) => boolean,
): boolean {
  return Boolean(viewer?.cloudHome && viewer.canSave) && state.connected && state.instances.length > 0 && !state.instances.some((instance) => instance.creditReturns || ready(instance));
}


export function reducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") return true;
  return globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}
