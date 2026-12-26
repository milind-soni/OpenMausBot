import { useState } from "react";
import { MoreHorizontal } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { failureWords } from "@/lib/team-apps";
import { useFeature } from "@/lib/use-feature";
import { useStoreDispatch } from "@/state/store-select";
import { isBurgerSource } from "../../../shared/skill-burger/saved";
import { useBotEditor } from "../bot-settings/BotEditorContext";
import { useOrgSkills } from "../bot-settings/OrgSkillsCard";
import { canUseOnAllBots, onAllBots, SkillReviewDialog, skillSwitchOn, useManagedSkills, useSkillImport, type ManagedSkill } from "../bot-settings/SkillsSection";
import { ConfirmDialog } from "../ConfirmDialog";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { SavedWorkflowsCard } from "../skill-burger/SavedWorkflowsCard";
import type { BotPageContext } from "./BotPanelHome";
import { WIDE_FIELD } from "./look";
import { PanelRow, ROW_BUTTON, RowGroup, RowNote, StillRow, SwitchRow } from "./PanelRows";

export function SkillsPage({ bot }: BotPageContext) {
  const { request } = useBotEditor(), dispatch = useStoreDispatch(), workflows = useFeature("skillBurger");
  const skills = useManagedSkills(bot), offered = useOrgSkills(bot, () => void skills.refresh());
  const add = useSkillImport(bot.id, skills, t("botPanel.skills.importFailed"));
  const [removing, setRemoving] = useState<ManagedSkill | null>(null);
  if (skills.loading) return null;
  const working = Boolean(skills.working);
  const own = skills.skills.filter((skill) => skill.origin !== "project" && !isBurgerSource(skill.source)), project = skills.skills.filter((skill) => skill.origin === "project");

  const remove = async (skill: ManagedSkill) => {
    setRemoving(null);
    skills.setWorking(skill.name);
    skills.setError("");
    try {
      await request(`/api/bots/${bot.id}/skills/${encodeURIComponent(skill.name)}${skill.allBots ? "/all-bots" : ""}`, { method: "DELETE" });
      await skills.refresh();
    } catch (cause) {
      skills.setError(cause instanceof Error && cause.message ? cause.message : t("botPanel.skills.removeFailed"));
    } finally {
      skills.setWorking("");
    }
  };
  const menu = (skill: ManagedSkill) => {
    if (skill.origin === "imported" || skill.origin === "native") return null;
    const items: SidebarMenuItem[] = [
      ...(canUseOnAllBots(skill) ? [{ key: "all", label: t("skills.allBots.use"), disabled: working, onSelect: () => void skills.putOnAllBots(skill) }] : []),
      { key: "remove", label: t("teamApps.remove"), disabled: working, onSelect: () => setRemoving(skill) },
    ];
    return <SidebarPopoverMenu items={items} ariaLabel={t("teamApps.actions", { app: skill.name })} align="end" triggerClassName={cn(ROW_BUTTON, "text-ink-tertiary")} renderTrigger={() => <MoreHorizontal size={16} aria-hidden="true" />} />;
  };
  const words = (skill: ManagedSkill) => ({ label: skill.name, line: skill.description || skill.source });

  return (
    <>
      {workflows && <SavedWorkflowsCard botId={bot.id} threadId={bot.threadId} />}
      <div className="flex flex-col">
        {own.map((skill) => (
          <SwitchRow key={skill.name} {...words(skill)} line={onAllBots(skill) ? t("skills.allBots.tag") : words(skill).line} data-bot-item={`skill:${skill.name}`} name={t("botSettings.simple.skillToggle", { name: skill.name })}
            checked={skillSwitchOn(skill)} disabled={working} onChange={() => void skills.toggle(skill)} more={menu(skill)} />
        ))}
        {!own.length && !skills.error && <RowNote>{t("botSettings.simple.noSkills")}</RowNote>}
        {skills.note && <RowNote>{skills.note}</RowNote>}
        {skills.error && !skills.reviewing && <RowNote wrong>{skills.error}</RowNote>}
      </div>
      {project.length > 0 && <RowGroup label={t("botPanel.skills.project")}>{project.map((skill) => <StillRow key={skill.name} {...words(skill)} />)}</RowGroup>}
      {offered.organization && (
        <RowGroup label={t("orgLibrary.tab", { name: offered.organization })}>
          {offered.skills.map((skill) => (
            <StillRow key={`${skill.installId}:${skill.name}`} label={skill.name} line={skill.description}>
              {skill.added ? <span className="text-ink-tertiary">{t("orgLibrary.added")}</span>
                : <button type="button" disabled={offered.working !== ""} aria-label={t("orgLibrary.skillAddAria", { name: skill.name })} onClick={() => void offered.add(skill)} className={ROW_BUTTON}>{t("orgLibrary.add")}</button>}
            </StillRow>
          ))}
          {offered.error && <RowNote wrong>{offered.error}</RowNote>}
        </RowGroup>
      )}
      <div className="flex flex-col">
        <form data-bot-form="skill" className="relative mb-1" onSubmit={(event) => { event.preventDefault(); void add.submit("url"); }}>
          <input value={add.source} disabled={Boolean(add.importing)} placeholder={t("botPanel.skills.importPlaceholder")} aria-label={t("skills.import.label")} autoCapitalize="off" spellCheck={false} className={cn(WIDE_FIELD, add.source.trim() && "pe-20")}
            onChange={(event) => add.setSource(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault(); }} />
          {add.source.trim() && <button type="submit" disabled={Boolean(add.importing)} className={cn(ROW_BUTTON, "absolute end-0 top-0 m-0")}>{t(add.importing === "url" ? "skills.import.importing" : "common.add")}</button>}
        </form>
        {add.imported?.map((line) => <RowNote key={line}>{line}</RowNote>)}
        {add.canPick && <PanelRow data-bot-action="skill-folder" label={t("templateImport.chooseFolder")} opens={false} disabled={Boolean(add.importing)} onClick={() => void add.submit("folder")} />}
        <PanelRow data-bot-action="all-skills" label={t("skillsFinder.openManager")} onClick={() => { dispatch({ type: "toggleSettings", open: false }); dispatch({ type: "showSkills", botId: bot.id }); }} />
      </div>
      {removing && (
        <ConfirmDialog open title={t("teamApps.removeTitle", { app: removing.name })}
          body={t(removing.origin === "library" ? "botPanel.skills.staysInLibrary" : removing.allBots ? "botPanel.skills.goneForAll" : "botPanel.skills.gone", { name: bot.name })}
          confirmLabel={t("teamApps.remove")} onCancel={() => setRemoving(null)} onConfirm={() => void remove(removing)} />
      )}
      {skills.reviewing && (
        <SkillReviewDialog skill={skills.reviewing.skill} text={skills.reviewing.text} error={skills.error && failureWords(skills.error)} working={skills.working === skills.reviewing.skill.name}
          onCancel={() => skills.setReviewing(null)} onEnable={() => void skills.enableReviewed()} />
      )}
    </>
  );
}
