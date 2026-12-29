import { useMemo } from "react";
import { t } from "@/lib/i18n";
import { groupDisplayName } from "@/lib/group-name";
import type { BusyRoster } from "@/lib/workspace-busy-line";
import { useStoreSelector } from "@/state/store-select";
import { AdminOnly } from "../../AdminOnly";
import { CloudKeepHere } from "../../CloudKeepHere";
import { CloudCopySettings } from "../../CopyToMyCloud";
import { CompanyBackupSettings } from "../../CompanyBackupSettings";
import { GrokConnectorPart } from "../../GrokConnector";
import { ImportSettings } from "../../ImportSettings";
import { SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { WorkspaceBackupSettings } from "../../WorkspaceBackupSettings";
import { useSettingsShell } from "../settings-shell";

function MoveSection() {
  const { ctx } = useSettingsShell();
  if (!ctx.here || !window.ogb?.cloudSendPage) return null;
  return <>
    <CloudCopySettings bridge={window.ogb.cloudSendPage} />
    <CloudKeepHere bridge={window.ogb.cloudSendPage} />
  </>;
}

/** The bots and groups the sidebar shows, by id: the only ones the page names when they keep a backup waiting. */
function useBusyRoster(): BusyRoster {
  const bots = useStoreSelector((state) => state.bots);
  const groups = useStoreSelector((state) => state.groups);
  return useMemo(() => ({
    // A page drawn before the first snapshot has neither list yet.
    bots: new Map((bots ?? []).filter((bot) => !bot.hidden).map((bot) => [bot.id, bot.name])),
    groups: new Map((groups ?? []).map((group) => [group.id, groupDisplayName(group)])),
  }), [bots, groups]);
}

export function ImportExportPage() {
  const { place, ctx } = useSettingsShell();
  const roster = useBusyRoster();
  return <AdminOnly>
    <WorkspaceBackupSettings place={place} roster={roster} layout={({ importRow, exportRow }) => <>
      {!ctx.teamLayout && <GrokConnectorPart />}
      <SettingsGroup label={t("settings.data.bringIn")} block="bring-in">
        <ImportSettings aiApps={!ctx.teamLayout}>{importRow}</ImportSettings>
      </SettingsGroup>
      <SettingsGroup label={t("settings.data.takeOut")} block="take-out">
        <SettingsRows>{exportRow}</SettingsRows>
        <CompanyBackupSettings />
      </SettingsGroup>
      <MoveSection />
    </>} />
  </AdminOnly>;
}
