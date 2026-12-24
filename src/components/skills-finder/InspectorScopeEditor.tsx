import { Check } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { normalizeSkillScope, type SkillDeviceEntry, type SkillScope, type WorkspaceSkillItem } from "../../../shared/workspace-skills";
import { Switch } from "../SettingsPrimitives";
import type { FinderBotSummary } from "./finder-model";

const BOT_FILTER_THRESHOLD = 8;

function toggleInList(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export function InspectorScopeEditor({
  skill,
  scopeLabel,
  bots,
  departments,
  devices,
  busy,
  onUpdateScope,
}: {
  skill: WorkspaceSkillItem;
  scopeLabel: string;
  bots: readonly FinderBotSummary[];
  departments: readonly string[];
  devices: readonly SkillDeviceEntry[];
  busy: boolean;
  onUpdateScope?: (skill: WorkspaceSkillItem, nextScope: SkillScope) => void;
}) {
  const [botQuery, setBotQuery] = useState("");

  if (skill.origin === "computer" || (skill.origin === "workspace" && (skill.readOnly || !onUpdateScope))) return null;

  const editableScope = skill.origin === "workspace" && !skill.readOnly && Boolean(onUpdateScope);
  if (!editableScope) {
    const hintKey = skill.origin === "library"
      ? "skillsFinder.scope.managedLibrary"
      : skill.origin === "linked"
        ? "skillsFinder.scope.managedLinked"
        : "skillsFinder.scope.managedBot";
    return (
      <section className="flex flex-col gap-1.5" data-scope-readonly={skill.origin}>
        <span className="text-[12px] font-medium text-ink-tertiary">{t("skillsFinder.col.scope")}</span>
        <div className="flex flex-col gap-1 rounded-xl border border-hairline bg-card px-3 py-2.5">
          <div className="text-[13px] font-medium text-ink">{scopeLabel}</div>
          <div className="text-[12px] text-ink-tertiary">{t(hintKey)}</div>
        </div>
      </section>
    );
  }

  const scope = skill.scope;
  const allDepartments = [...new Set([...departments, ...scope.departments])].sort((a, b) => a.localeCompare(b));
  const knownBotIds = new Set(bots.map((b) => b.id));
  const visibleBots: FinderBotSummary[] = [
    ...bots.filter((b) => !b.hidden || scope.bots.includes(b.id)),
    ...scope.bots.filter((id) => !knownBotIds.has(id)).map((id) => ({ id, name: id })),
  ];
  const query = botQuery.trim().toLowerCase();
  const filteredBots = query
    ? visibleBots.filter((b) => b.name.toLowerCase().includes(query) || (b.section ?? "").toLowerCase().includes(query))
    : visibleBots;
  const selectedDevices = scope.devices ?? [];
  const allDeviceIds = [...new Set([...devices.map((d) => d.id), ...selectedDevices])];
  const hasAnyRecipient = scope.allBots
    || scope.departments.length > 0
    || scope.bots.length > 0
    || selectedDevices.length > 0;

  const emitScope = (patch: Partial<SkillScope>) => {
    onUpdateScope?.(skill, normalizeSkillScope({ ...scope, ...patch }));
  };

  const toggleAllBots = () => {
    if (scope.allBots) {
      emitScope({ allBots: false, departments: [], bots: [], devices: [] });
    } else {
      emitScope({ allBots: true, departments: [], bots: [], devices: [] });
    }
  };

  const botOffText = skill.botOff.length === 1
    ? t("skillsFinder.scope.botOffOne")
    : skill.botOff.length > 1
      ? t("skillsFinder.scope.botOffCount", { count: skill.botOff.length })
      : "";

  return (
    <section className="flex flex-col gap-1.5" data-scope-editor={skill.id}>
      <span className="text-[12px] font-medium text-ink-tertiary">{t("skillsFinder.col.scope")}</span>
      <div className="flex flex-col gap-3 rounded-xl border border-hairline bg-card p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-ink">{t("skillsFinder.allBots")}</span>
          <Switch
            checked={scope.allBots}
            disabled={busy}
            aria-label={t("skillsFinder.allBots")}
            onClick={toggleAllBots}
          />
        </div>

        {scope.allBots && (
          <p className="text-[12px] text-ink-tertiary">{t("skillsFinder.scope.allBotsHint")}</p>
        )}

        {!scope.allBots && (
          <>
            {allDepartments.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-ink-tertiary">{t("skillsFinder.group.departments")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {allDepartments.map((dept) => {
                    const selected = scope.departments.includes(dept);
                    return (
                      <button
                        key={dept}
                        type="button"
                        disabled={busy}
                        aria-pressed={selected}
                        data-scope-dept={dept}
                        onClick={() => emitScope({ allBots: false, departments: toggleInList(scope.departments, dept) })}
                        className={cn("ui-pill", selected && "border-accent/50 bg-accent/12 text-ink")}
                      >
                        {selected && <Check size={12} className="shrink-0 text-accent-text" aria-hidden="true" />}
                        <span dir="auto" className="truncate">{dept}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {visibleBots.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-ink-tertiary">{t("skillsFinder.group.bots")}</span>
                {visibleBots.length > BOT_FILTER_THRESHOLD && (
                  <input
                    dir="auto"
                    value={botQuery}
                    onChange={(e) => setBotQuery(e.target.value)}
                    placeholder={t("skillsFinder.scope.filterBots")}
                    aria-label={t("skillsFinder.scope.filterBots")}
                    className="h-7 w-full rounded-lg border border-hairline bg-inset px-2 text-[12px] text-ink outline-none placeholder:text-ink-tertiary focus:border-focus"
                  />
                )}
                <div className="flex flex-wrap gap-1.5">
                  {filteredBots.map((bot) => {
                    const selected = scope.bots.includes(bot.id);
                    return (
                      <button
                        key={bot.id}
                        type="button"
                        disabled={busy}
                        aria-pressed={selected}
                        data-scope-bot={bot.id}
                        onClick={() => emitScope({ allBots: false, bots: toggleInList(scope.bots, bot.id) })}
                        className={cn("ui-pill", selected && "border-accent/50 bg-accent/12 text-ink")}
                      >
                        {selected && <Check size={12} className="shrink-0 text-accent-text" aria-hidden="true" />}
                        <span dir="auto" className="truncate">{bot.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {allDeviceIds.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-ink-tertiary">{t("skillsFinder.scope.devices")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {allDeviceIds.map((deviceId) => {
                    const selected = selectedDevices.includes(deviceId);
                    const label = devices.find((d) => d.id === deviceId)?.label ?? deviceId;
                    return (
                      <button
                        key={deviceId}
                        type="button"
                        disabled={busy}
                        aria-pressed={selected}
                        data-scope-device={deviceId}
                        onClick={() => emitScope({ allBots: false, devices: toggleInList(selectedDevices, deviceId) })}
                        className={cn("ui-pill", selected && "border-accent/50 bg-accent/12 text-ink")}
                      >
                        {selected && <Check size={12} className="shrink-0 text-accent-text" aria-hidden="true" />}
                        <span dir="auto" className="truncate">{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {!hasAnyRecipient && (
              <div className="text-[12px] text-ink-tertiary">{t("skillsFinder.unassigned")}</div>
            )}
          </>
        )}

        {botOffText && (
          <div className="text-[12px] text-ink-tertiary">{botOffText}</div>
        )}
      </div>
    </section>
  );
}
