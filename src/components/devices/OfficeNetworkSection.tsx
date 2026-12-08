import { useCallback, useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { ConfirmDialog } from "../ConfirmDialog";
import { CommandLine, SETTINGS_INPUT, SettingRow, SettingsEmptyRow, SettingsField, SettingsFormFoot, SettingsGroup, SettingsRows, StatusDot } from "../SettingsPrimitives";
import { useSettingsShell } from "../settings/settings-shell";

/** One network connector, as GET /api/network-connectors lists it. */
interface Connector { id: string; name: string; sites: string[]; enrolled: boolean; online: boolean; reaches: string[] | null }
/** What IT runs inside the office: the program's address and the command with its one-time code. */
interface Install { download: string; run: string }

const REFRESH_MS = 10_000;

/** A Team Cloud's network connectors, for its owner and admins: a small program inside the office carries bots to the
 * sites listed here, and only those. */
export function OfficeNetworkSection() {
  const { ctx } = useSettingsShell();
  const shown = ctx.team && ctx.admin && !ctx.client;
  const [connectors, setConnectors] = useState<Connector[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [sites, setSites] = useState("");
  const [install, setInstall] = useState<{ name: string; install: Install } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Connector | null>(null);

  const load = useCallback(() => api<{ connectors?: Connector[] }>("/api/network-connectors")
    .then((answer) => setConnectors(answer.connectors ?? []), () => setConnectors((current) => current ?? [])), []);
  useEffect(() => {
    if (!shown) return;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [shown, load]);
  if (!shown) return null;

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await work(); await load(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); }
  };
  const add = () => act(async () => {
    const made = await api<{ connector: Connector; install: Install }>("/api/network-connectors", { method: "POST", body: JSON.stringify({ name, sites: sites.split(/[\s,]+/).filter(Boolean) }) });
    setInstall({ name: made.connector.name, install: made.install });
    setAdding(false);
    setName("");
    setSites("");
  });
  const newCode = (connector: Connector) => act(async () => {
    const made = await api<{ install: Install }>(`/api/network-connectors/${connector.id}/code`, { method: "POST" });
    setInstall({ name: connector.name, install: made.install });
  });
  const remove = (connector: Connector) => act(async () => {
    await api(`/api/network-connectors/${connector.id}`, { method: "DELETE" });
    if (install?.name === connector.name) setInstall(null);
  });
  const state = (connector: Connector) => connector.online ? t("officeNetwork.online") : connector.enrolled ? t("officeNetwork.offline") : t("officeNetwork.waiting");

  return (
    <SettingsGroup label={t("officeNetwork.title")} block="office-network" description={t("officeNetwork.description")}
      actions={!adding && <button type="button" className="settings-quiet cursor-pointer" onClick={() => { setAdding(true); setInstall(null); }}>{t("officeNetwork.add")}</button>}>
      {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
      {install && (
        <SettingsRows>
          <div data-office-network-install="" className="flex flex-col gap-3 px-4 py-3">
            <div className="text-[14px] leading-5 text-ink">{t("officeNetwork.install.title", { name: install.name })}</div>
            <ol className="flex list-decimal flex-col gap-2 ps-4 text-[13px] leading-[18px] text-ink-secondary">
              <li>{t("officeNetwork.install.download")} <a className="text-accent-text underline underline-offset-2" href={install.install.download} download>network-connector.mjs</a></li>
              <li>{t("officeNetwork.install.run")}<div className="mt-1"><CommandLine command={install.install.run} copyLabel={t("officeNetwork.install.copy")} /></div></li>
            </ol>
            <div className="text-[12px] leading-4 text-ink-secondary">{t("officeNetwork.install.once")}</div>
          </div>
          <SettingsFormFoot><button type="button" className="ui-button ui-button-sm" onClick={() => setInstall(null)}>{t("common.done")}</button></SettingsFormFoot>
        </SettingsRows>
      )}
      {adding && (
        <SettingsRows>
          <div data-office-network-form="" className="flex flex-col gap-3 px-4 py-3">
            <SettingsField label={t("officeNetwork.form.name")}>
              <input className={SETTINGS_INPUT} value={name} maxLength={60} placeholder={t("officeNetwork.form.namePlaceholder")} onChange={(event) => setName(event.target.value)} autoFocus />
            </SettingsField>
            <SettingsField label={t("officeNetwork.form.sites")} hint={t("officeNetwork.form.sitesHint")}>
              <textarea className={`${SETTINGS_INPUT} h-20 py-1.5 font-mono text-[12px]`} value={sites} placeholder={"snipeit.corp:443\nhelpdesk.corp:443"} onChange={(event) => setSites(event.target.value)} />
            </SettingsField>
          </div>
          <SettingsFormFoot>
            <button type="button" className="settings-quiet cursor-pointer" onClick={() => setAdding(false)}>{t("common.cancel")}</button>
            <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy || !name.trim() || !sites.trim()} onClick={() => void add()}>{t("officeNetwork.form.create")}</button>
          </SettingsFormFoot>
        </SettingsRows>
      )}
      <SettingsRows>
        {connectors?.length === 0 && <SettingsEmptyRow>{t("officeNetwork.empty")}</SettingsEmptyRow>}
        {connectors?.map((connector) => (
          <div key={connector.id} data-office-connector={connector.id} className="contents">
            <SettingRow title={connector.name}
              subtitle={<><StatusDot tone={connector.online ? "success" : connector.enrolled ? "warning" : null} />{state(connector)} · <span className="font-mono text-[12px]">{connector.sites.join(", ")}</span></>}>
              <button type="button" className="settings-quiet cursor-pointer" disabled={busy} onClick={() => void newCode(connector)}>{t("officeNetwork.newCode")}</button>
              <button type="button" className="settings-quiet cursor-pointer" data-danger="" disabled={busy} onClick={() => setRemoving(connector)}>{t("officeNetwork.remove")}</button>
            </SettingRow>
          </div>
        ))}
      </SettingsRows>
      <ConfirmDialog open={removing !== null} tone="danger" title={t("officeNetwork.removeTitle", { name: removing?.name ?? "" })} body={t("officeNetwork.removeBody")}
        confirmLabel={t("officeNetwork.remove")} pending={busy} onCancel={() => setRemoving(null)}
        onConfirm={() => { const connector = removing; setRemoving(null); if (connector) void remove(connector); }} />
    </SettingsGroup>
  );
}
