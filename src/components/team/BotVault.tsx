import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { listVault } from "@/lib/vault";
import { useStoreDispatch } from "@/state/store-select";
import { loginUsableBy } from "../../../shared/logins";
import type { BotPageContext } from "./BotPanelHome";
import { PanelRow, RowNote, StillRow } from "./PanelRows";

interface Saved { key: string; label: string; line?: string }

/** What the bot may sign in with, by name. The Vault itself is where any of it is added or changed. */
export function VaultPage({ bot }: BotPageContext) {
  const dispatch = useStoreDispatch(), [saved, setSaved] = useState<Saved[] | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    listVault().then(({ logins = [], secrets = [] }) => {
      if (!live) return;
      setSaved([
        ...logins.filter((login) => loginUsableBy(login, bot.id)).map((login) => ({ key: `login:${login.id}`, label: login.site, line: login.username })),
        ...secrets.filter((secret) => loginUsableBy(secret, bot.id)).map((secret) => ({ key: `secret:${secret.id}`, label: secret.name })),
      ].sort((a, b) => a.label.localeCompare(b.label)));
    }, () => { if (live) setSaved("failed"); });
    return () => { live = false; };
  }, [bot.id]);
  if (saved === null) return null;
  return (
    <div className="flex flex-col">
      {saved === "failed" ? <RowNote wrong>{t("settings.vault.loadError")}</RowNote>
        : saved.length ? saved.map(({ key, label, line }) => <StillRow key={key} label={label} line={line} data-bot-item={key} />)
          : <RowNote>{t("botSettings.vault.empty")}</RowNote>}
      <PanelRow data-bot-action="vault" label={t("botPanel.vault.open")} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "vault" })} />
    </div>
  );
}
