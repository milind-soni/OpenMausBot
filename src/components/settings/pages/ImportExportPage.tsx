import { t } from "@/lib/i18n";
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

export function ImportExportPage() {
  return <AdminOnly>
    <WorkspaceBackupSettings layout={({ importRow, exportRow }) => <>
      <GrokConnectorPart />
      <SettingsGroup label={t("settings.data.bringIn")} block="bring-in">
        <ImportSettings>{importRow}</ImportSettings>
      </SettingsGroup>
      <SettingsGroup label={t("settings.data.takeOut")} block="take-out">
        <SettingsRows>{exportRow}</SettingsRows>
        <CompanyBackupSettings />
      </SettingsGroup>
      <MoveSection />
    </>} />
  </AdminOnly>;
}
