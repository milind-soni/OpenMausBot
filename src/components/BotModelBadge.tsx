import type { Bot, InstanceInfo } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { engineDisplayName } from "@/lib/engine-name";
import { modelProviderPreset, PROVIDER_ICON_LABELS } from "../../shared/provider-icon";
import { InstanceProviderMark } from "./ProviderIcons";

export interface BotModel {
  instance: InstanceInfo;
  label: string;
  provider?: string;
}

export function botModel(bot: Pick<Bot, "modelSelection">, instances: InstanceInfo[]): BotModel | null {
  const instance = instances.find((item) => item.instanceId === bot.modelSelection.instanceId);
  if (!instance) return null;
  const id = bot.modelSelection.model || instance.models?.default || "";
  const option = instance.models?.options?.find((candidate) => candidate.id === id);
  const label = option?.label ?? id;
  const provider = option?.provider?.trim();
  return { instance, label: label || engineDisplayName(instance), ...(provider ? { provider } : {}) };
}

function providerName(provider: string): string {
  const preset = modelProviderPreset(provider);
  return preset ? PROVIDER_ICON_LABELS[preset] : provider;
}

/** The model and its connection; a model the list names a vendor for shows that vendor and the connection apart. */
export function botModelDescription(model: BotModel): string {
  const connection = engineDisplayName(model.instance);
  return model.provider
    ? t("sidebar.bot.modelWithProvider", { model: model.label, provider: providerName(model.provider), connection })
    : t("sidebar.bot.modelBadge", { model: model.label, engine: connection });
}

export function botModelMark(model: BotModel): Pick<InstanceInfo, "driverKind" | "icon"> {
  const preset = modelProviderPreset(model.provider);
  return preset ? { driverKind: model.instance.driverKind, icon: { kind: "preset", preset } } : model.instance;
}

export function botTooltip(bot: Pick<Bot, "name" | "title" | "chiefOfStaff" | "modelSelection">, instances: InstanceInfo[]): string {
  const model = botModel(bot, instances);
  return [
    bot.name,
    bot.title.trim(),
    bot.chiefOfStaff ? t("sidebar.bot.chiefOfStaff") : "",
    model ? botModelDescription(model) : "",
  ].filter(Boolean).join(" · ");
}

export function BotModelBadge({ bot, instances, avatarSize }: {
  bot: Pick<Bot, "modelSelection">;
  instances: InstanceInfo[];
  avatarSize: number;
}) {
  const model = botModel(bot, instances);
  if (!model) return null;
  const size = Math.max(14, Math.round(avatarSize * 0.4));
  const description = botModelDescription(model);
  return (
    <span data-testid="model-badge" role="img" aria-label={description} title={description}
      className="absolute -bottom-0.5 -left-0.5 flex items-center justify-center rounded-full border-2 border-panel bg-panel"
      style={{ width: size, height: size }}>
      <InstanceProviderMark instance={botModelMark(model)} size={size - 4} subtle />
    </span>
  );
}

/** A conversation's own model, when it runs on another one than its bot. */
export function threadOwnModel(thread: Partial<Pick<Bot, "modelSelection">>, bot: Pick<Bot, "modelSelection">, instances: InstanceInfo[]): BotModel | null {
  if (!thread.modelSelection) return null;
  const own = botModel({ modelSelection: thread.modelSelection }, instances);
  const base = botModel(bot, instances);
  return own && (own.instance.instanceId !== base?.instance.instanceId || own.label !== base.label) ? own : null;
}

export function ThreadModelMark({ model }: { model: BotModel }) {
  const description = botModelDescription(model);
  return (
    <span data-thread-model="" role="img" aria-label={description} title={description} className="flex shrink-0">
      <InstanceProviderMark instance={botModelMark(model)} size={12} subtle />
    </span>
  );
}

/** Simple mode's faded engine mark, which the row shows on hover, keyboard focus and touch screens. It has no title of its own, so hovering it still shows the row's tooltip with the model and its connection. */
export function BotEngineMark({ bot, instances, className }: { bot: Pick<Bot, "modelSelection">; instances: InstanceInfo[]; className?: string }) {
  const model = botModel(bot, instances);
  if (!model) return null;
  return (
    <span data-testid="model-badge" role="img" aria-label={botModelDescription(model)}
      className={cn("flex shrink-0", className)}>
      <InstanceProviderMark instance={botModelMark(model)} size={14} subtle />
    </span>
  );
}
