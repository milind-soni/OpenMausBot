import type { Bot, InstanceInfo } from "@/state/store";
import type { ConfigStatus } from "@/state/config-status";
import type { Routine } from "@/lib/routines";
import type { DepartmentMetaSnapshot } from "../../shared/wire";
import { otherSignInOfSameSubscription } from "../../shared/limit-backup";
import { isGlmOrigin } from "../../shared/glm-provider";
import { isPlaceId } from "../../shared/place-ids";
import { recoveryCapabilityProblem } from "../../shared/recovery-compatibility";
import { t } from "@/lib/i18n";

export { engineDisplayName } from "@/lib/engine-name";

export function isGlmInstance(instance?: InstanceInfo): boolean {
  return instance?.driverKind === "openai-compat" && isGlmOrigin(instance.url ?? "");
}

export function configuredModelInstances(instances: readonly InstanceInfo[], selectedInstanceId?: string): InstanceInfo[] {
  return instances.filter((instance) =>
    instance.instanceId === selectedInstanceId
      || (instance.snapshot.state === "available" && (instance.models.options.length > 0 || instance.snapshot.chatgptPlan === true
        || (isGlmInstance(instance) && instance.snapshot.authenticated === true))));
}

/** A paired client has no provider settings. Simple mode also opens the full rail for explicit setup. */
export function pickerLists(
  instances: readonly InstanceInfo[], selected: string | undefined, used: ReadonlySet<string>,
  advanced: boolean, remote: boolean,
) {
  const visible = remote ? configuredModelInstances(instances, selected) : pickerModelInstances(instances, selected, used, advanced);
  const rail = advanced || remote ? visible : configuredModelInstances(instances, selected);
  return { pickerInstances: rail, simpleInstances: visible };
}

/** Advanced also exposes grouped account switchers and explains blocked sign-ins. */
export function pickerModelInstances(
  instances: readonly InstanceInfo[],
  selectedInstanceId: string | undefined,
  used: ReadonlySet<string>,
  advanced = false,
): InstanceInfo[] {
  return configuredModelInstances(instances, selectedInstanceId).filter((instance) =>
    keptWithoutCustomModels(instance, selectedInstanceId, used)
      || instance.models.options.some((option) => option.custom)
      || (advanced && (signInFamily(instance) || instance.snapshot.paidPlanRequired || instance.snapshot.authenticationUnavailableReason)));
}

function keptWithoutCustomModels(instance: InstanceInfo, selectedInstanceId: string | undefined, used: ReadonlySet<string>): boolean {
  return instance.instanceId === selectedInstanceId
    || instance.policy !== undefined
    || instance.snapshot.authenticated !== false
    || isCustomOnly(instance)
    || used.has(instance.instanceId);
}

/** A signed-out provider kept only for its custom models: the group is useful without a sign-in, so its own-models
 * sign-in row is left out. */
export function hidesSignInForOwn(instance: InstanceInfo, selectedInstanceId: string | undefined, used: ReadonlySet<string>): boolean {
  return instance.models.options.some((option) => option.custom)
    && !keptWithoutCustomModels(instance, selectedInstanceId, used);
}

type EngineUse = Pick<Bot, "modelSelection" | "newThreadModel" | "imageModelSelection" | "tasks" | "fallback">;
type RoutineUse = Pick<Routine, "enabled" | "modelSelection">;

interface EngineUses {
  bots: readonly EngineUse[];
  routines?: readonly RoutineUse[];
  config?: {
    threadTitles?: Pick<NonNullable<ConfigStatus["threadTitles"]>, "model">;
    automaticRecovery?: Pick<NonNullable<ConfigStatus["automaticRecovery"]>, "enabled" | "backup">;
  } | null;
  departmentMeta?: Pick<DepartmentMetaSnapshot, "defaults">;
}

/** Every engine the app is set to run: a bot's own model, a chat thread, a backup, the image route, the new-thread
 * default, an enabled routine, the configured thread-title model, a department's new-bot default, or automatic
 * recovery's backup. The side-job helper is server config and is not visible here. */
export function usedInstanceIds({ bots, routines = [], config, departmentMeta }: EngineUses): Set<string> {
  const used = new Set<string>();
  const add = (selection: { instanceId?: string } | null | undefined) => {
    if (selection?.instanceId) used.add(selection.instanceId);
  };
  for (const bot of bots) {
    add(bot.modelSelection);
    add(bot.newThreadModel);
    add(bot.imageModelSelection);
    for (const task of bot.tasks ?? []) add(task.modelSelection);
    for (const backup of bot.fallback ?? []) add(backup);
  }
  for (const routine of routines) if (routine.enabled) add(routine.modelSelection);
  add(config?.threadTitles?.model);
  for (const defaults of Object.values(departmentMeta?.defaults ?? {})) add(defaults.modelSelection);
  if (config?.automaticRecovery?.enabled) add(config.automaticRecovery.backup);
  return used;
}

type WarnedUses = Omit<EngineUses, "bots" | "config"> & {
  bots: readonly (EngineUse & Partial<Pick<Bot, "id">>)[];
  config?: (NonNullable<EngineUses["config"]> & Pick<ConfigStatus, "reliedOnEngines">) | null;
};

/** A bot as it is used now: its archived threads run nothing until they are put back. */
export const withoutArchivedThreads = <T extends EngineUse>(bot: T): T => ({ ...bot, tasks: bot.tasks?.filter((task) => task.archivedAt === undefined) });

/** The engines whose trouble is worth a warning: usedInstanceIds without archived threads, with the ones only the server
 * runs or gives out (its helper, and the saved model for new bots). A bot of another place opened in place here runs on
 * that place's engines, whatever their ids. Which engines the picker lists stays usedInstanceIds'. */
export function warnedInstanceIds({ bots, ...uses }: WarnedUses): Set<string> {
  const used = usedInstanceIds({ ...uses, bots: bots.filter((bot) => !isPlaceId(bot.id)).map(withoutArchivedThreads) });
  for (const id of uses.config?.reliedOnEngines ?? []) used.add(id);
  return used;
}

export function isCustomOnly(instance: { access?: InstanceInfo["access"] } | undefined): boolean {
  return instance?.access === "custom";
}

/** A signed-in engine whose list it never gave is worth asking: a signed-out one would only refuse. */
export function modelsAwaitEngine(instance: Pick<InstanceInfo, "modelsUnconfirmed" | "snapshot"> | undefined): boolean {
  return instance?.modelsUnconfirmed === true
    && instance.snapshot.state === "available"
    && instance.snapshot.authenticated !== false;
}

export type SignInFamily = "claude" | "openai";

export function signInFamily(instance: { driverKind: string; access?: InstanceInfo["access"] } | undefined): SignInFamily | undefined {
  if (!instance || instance.access === "api") return undefined;
  // A custom Anthropic-compatible endpoint or Bedrock is its own provider, not another Claude sign-in.
  if (instance.driverKind === "claudeAgent") return instance.access === "custom" ? undefined : "claude";
  if (instance.driverKind === "codex") return "openai";
  return undefined;
}

export const SIGN_IN_FAMILY_LABEL: Record<SignInFamily, string> = { claude: "Claude", openai: "OpenAI" };

export function isClaudeAccount(instance: { driverKind: string; access?: InstanceInfo["access"] } | undefined): boolean {
  return signInFamily(instance) === "claude";
}

export function splitEngineRail<T>(instances: readonly T[]): {
  subscription: T[];
  api: T[];
  custom: T[];
} {
  const subscription: T[] = [];
  const api: T[] = [];
  const custom: T[] = [];
  for (const instance of instances) {
    const access = (instance as { access?: InstanceInfo["access"] }).access;
    if (access === "custom") custom.push(instance);
    else if (access === "api") api.push(instance);
    else subscription.push(instance);
  }
  return { subscription, api, custom };
}

/** What a person should know about `backup` as a backup for the main AI `main`, if anything. Another subscription
 * sign-in to the main AI takes over only while the main one is signed out, never at its usage limit (the server's
 * limitBackupAllowed rule); a pay-per-use key on either side still does. */
export function backupNote(main: InstanceInfo | undefined, backup: InstanceInfo): string | undefined {
  if (!main) return undefined;
  if (backup.instanceId === main.instanceId) return t("botPanel.backups.sameAccount");
  // Same rule as the server's billsEachUse: only an API-access engine counts as pay-per-use here. A key the CLI stored
  // itself (account method "api-key") does not, so the server still keeps it from taking over at the usage limit.
  if (otherSignInOfSameSubscription(main, backup) && backup.access !== "api" && main.access !== "api") return t("botPanel.backups.otherSignIn");
  const problem = recoveryCapabilityProblem(main, backup);
  if (problem === "workspace") return t("botPanel.backups.incompatibleWorkspace");
  if (problem === "tools") return t("botPanel.backups.incompatibleTools");
  return undefined;
}
