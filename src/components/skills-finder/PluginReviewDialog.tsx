import { useRef } from "react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import { joinSkillScanWarnings } from "@/lib/skill-scan-warning";
import type { LocaleKey } from "@/locales";
import type { PluginNotAdded, PluginReview, PluginReviewedSkill } from "../../../shared/workspace-skills";

const PART_LABEL: Record<PluginNotAdded["kind"], LocaleKey> = {
  commands: "skillsFinder.plugin.commands",
  agents: "skillsFinder.plugin.agents",
  hooks: "skillsFinder.plugin.hooks",
  mcpServers: "skillsFinder.plugin.mcpServers",
};

export function PluginReviewDialog({ plugin, busy, error, onClose, onAdd }: {
  plugin: PluginReview;
  busy: boolean;
  error: string;
  onClose: () => void;
  onAdd: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDialog(dialogRef, () => { if (!busy) onClose(); });
  const usable = [...plugin.skills, ...plugin.commands ?? []].filter((skill) => !skill.error).length;
  const problem = error
    || (plugin.installed ? t("skillsFinder.plugin.installed") : usable ? "" : t("skillsFinder.plugin.noSkills"));

  return (
    <div
      className="ui-scrim fixed inset-0 z-[90] flex items-center justify-center p-6"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-review-title"
        className="ui-modal flex max-h-full w-full max-w-lg flex-col p-5"
      >
        <h2 id="plugin-review-title" dir="auto" className="text-[17px] font-semibold text-ink">
          {t("skillsFinder.plugin.title", { name: plugin.version ? `${plugin.name} ${plugin.version}` : plugin.name })}
        </h2>
        {plugin.description && <p dir="auto" className="mt-1 line-clamp-3 text-[13px] text-ink-secondary">{plugin.description}</p>}

        <div className="mt-4 flex min-h-0 flex-col gap-4 overflow-y-auto">
          <ReviewedList title={t("skillsFinder.plugin.skills")} items={plugin.skills} />
          <ReviewedList title={t("skillsFinder.plugin.personCommands")} items={plugin.commands ?? []} prefix="/" />
          {plugin.notAdded.length > 0 && (
            <section>
              <h3 className="text-[12px] font-medium text-ink-tertiary">{t("skillsFinder.plugin.notAdded")}</h3>
              <dl className="mt-1.5 flex flex-col gap-1 text-[13px]">
                {plugin.notAdded.map((part) => (
                  <div key={part.kind} className="flex gap-2">
                    <dt className="shrink-0 text-ink-secondary">{t(PART_LABEL[part.kind])}</dt>
                    <dd dir="auto" className="min-w-0 break-words text-ink">{part.names.join(", ")}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
        </div>

        {problem && <div role="alert" className="mt-3 text-[12px] text-danger">{problem}</div>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className="ui-button">{t("common.cancel")}</button>
          <button type="button" disabled={busy || plugin.installed || usable === 0} onClick={onAdd} className="ui-button ui-button-primary">
            {t(busy ? "skills.import.importing" : "skillsFinder.plugin.add")}
          </button>
        </div>
      </div>
    </div>
  );
}

function ReviewedList({ title, items, prefix = "" }: { title: string; items: readonly PluginReviewedSkill[]; prefix?: string }) {
  if (!items.length) return null;
  return (
    <section>
      <h3 className="text-[12px] font-medium text-ink-tertiary">{title}</h3>
      <ul className="mt-1.5 flex flex-col gap-2.5">
        {items.map((skill, index) => (
          <li key={index} className="text-[13px]">
            <div className="font-medium text-ink">{prefix}{skill.name}</div>
            {skill.description && <div dir="auto" className="line-clamp-2 text-ink-secondary">{skill.description}</div>}
            {skill.scripts > 0 && <div className="text-[12px] text-ink-tertiary">{t("skillsFinder.plugin.scripts", { count: skill.scripts })}</div>}
            {skill.error && <div className="text-[12px] text-danger">{t("skillsFinder.plugin.skipped", { reason: skill.error })}</div>}
            {skill.warnings.length > 0 && (
              <div className="text-[12px] text-warning">{joinSkillScanWarnings(skill.warnings)} · {t("skillsFinder.plugin.startsOff")}</div>
            )}
            {skill.needsPluginFiles && <div className="text-[12px] text-warning">{t("skillsFinder.plugin.needsFiles")}</div>}
          </li>
        ))}
      </ul>
    </section>
  );
}
