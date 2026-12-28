import { useState } from "react";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useBotsApartFromTurns } from "@/state/apart-from-turns";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { TeamPeopleCard } from "../../CloudAccountSettings";
import { ActivitySection } from "../../ActivitySection";
import { AttachmentStorageSettings } from "../../AttachmentStorageSettings";
import { MaskedWords } from "../../MaskedWords";
import { AccessOverview } from "../../bot-access/AccessOverview";
import { PeopleSection } from "../../PeopleSection";
import { SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { ThreadCleanupSettings } from "../../ThreadCleanupSettings";
import { VaultSettings } from "../../VaultSettings";
import { WorkspacesSection } from "../../WorkspacesSection";
import { AdvancedPagePart } from "../AdvancedSection";
import { useSettingsShell } from "../settings-shell";

export function VaultPage() {
  const ownerOrAdmin = useOwnerOrAdmin(), bots = useBotsApartFromTurns();
  const [vaultRevision, reloadVault] = useState(0);
  const [maskRevision, reloadMasks] = useState(0);
  return (
    <div data-settings-block="saved" className="flex flex-col gap-6">
      <VaultSettings revision={vaultRevision} onChange={() => reloadMasks(n => n + 1)} />
      {ownerOrAdmin !== false && <MaskedWords bots={bots} revision={maskRevision} onChange={() => reloadVault(n => n + 1)} />}
    </div>
  );
}

export function DataPage() {
  const { ctx } = useSettingsShell();
  return <>
    <AdvancedPagePart anchor="storage"><SettingsGroup label={t("settings.data.storage")} block="storage">
      <SettingsRows><AttachmentStorageSettings /></SettingsRows>
    </SettingsGroup></AdvancedPagePart>
    {ctx.advanced && <ThreadCleanupSettings />}
    {!ctx.desktop && ctx.admin && <AdvancedPagePart anchor="activity"><ActivitySection /></AdvancedPagePart>}
  </>;
}

export function PeoplePage() {
  const { ctx } = useSettingsShell();
  const team = useStoreSelector(s => s.config?.team);
  const people = useTeamPeople();
  return <>
    {ctx.team && ctx.admin && people?.admin && team?.cloudPage && <TeamPeopleCard team={team} admin owner={people.me?.role === "owner"} />}
    {!ctx.desktop && !ctx.cloud && <SettingsGroup block="members"><PeopleSection /></SettingsGroup>}
    {ctx.team && <SettingsGroup label={t("settings.section.botAccess")} block="bot-access"
      footnote={!ctx.desktop ? t("settings.people.activityIn") : undefined}><AccessOverview /></SettingsGroup>}
  </>;
}

export function InstallationsPage() {
  return <WorkspacesSection />;
}
