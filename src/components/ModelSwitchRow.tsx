import type { ReactNode } from "react";
import { ArrowLeftRight, ArrowRight } from "lucide-react";
import { t } from "@/lib/i18n";
import { modelName, nameBesideMark } from "@/lib/simple-model-menu";
import { useStoreSelector } from "@/state/store-select";
import type { InstanceInfo, Message } from "@/state/store";
import { InstanceProviderMark } from "./ProviderIcons";

type RanOn = NonNullable<Message["modelSwitch"]>["from"];

function Side({ ranOn, instances }: { ranOn: RanOn; instances: readonly InstanceInfo[] }) {
  const instance = instances.find((one) => one.instanceId === ranOn.instanceId);
  const name = modelName(instance, ranOn.model);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
      {instance && <InstanceProviderMark instance={instance} size={14} />}
      <span className="truncate" title={name}>{instance ? nameBesideMark(instance, name) : name}</span>
    </span>
  );
}

export function ModelSwitchLine({ message, instances }: { message: Message; instances: readonly InstanceInfo[] }) {
  const change = message.modelSwitch;
  if (!change) return null;
  const label = (side: RanOn) => modelName(instances.find((one) => one.instanceId === side.instanceId), side.model);
  return (
    <div role="status" aria-live="polite" data-model-switch="" aria-label={t("chat.modelSwitchAria", { from: label(change.from), to: label(change.to) })} className="flex items-center gap-3 py-1 text-[13px] leading-5 text-ink-secondary">
      <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
      <span className="inline-flex min-w-0 flex-wrap items-center justify-center gap-x-2">
        <span className="inline-flex items-center gap-2">
          <ArrowLeftRight size={14} aria-hidden="true" className="shrink-0" />
          {t("chat.modelSwitch")}
        </span>
        <span className="inline-flex min-w-0 items-center gap-2">
          <Side ranOn={change.from} instances={instances} />
          <ArrowRight size={14} aria-hidden="true" className="shrink-0 rtl:rotate-180" />
          <Side ranOn={change.to} instances={instances} />
        </span>
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
    </div>
  );
}

function ModelSwitchRow({ message }: { message: Message }) {
  return <ModelSwitchLine message={message} instances={useStoreSelector((state) => state.instances)} />;
}

export function withModelSwitch(reply: Message | undefined, divider: ReactNode): ReactNode {
  return reply ? <><ModelSwitchRow message={reply} />{divider}</> : divider;
}
