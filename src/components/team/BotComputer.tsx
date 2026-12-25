import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { browserScope } from "@/lib/team-browser";
import { api, type Bot } from "@/state/store";
import { sameItems, useStoreSelector } from "@/state/store-select";
import { useOpenComputer, usePlaceChooser } from "../bot-panel/ComputerTab";
import { CookieImportDialog, cookieImportAvailable } from "../browser/cookie-import";
import type { BotPageContext } from "./BotPanelHome";
import { PanelRow, ChoiceRows, ROW_BUTTON, RowGroup, RowNote, StillRow } from "./PanelRows";

interface Site { site: string; direct?: boolean }

function Sites({ bot }: { bot: Bot }) {
  const [sites, setSites] = useState<Site[] | null>(null), [failed, setFailed] = useState(false), [working, setWorking] = useState(false);
  const sharedBy = useStoreSelector((state) => (bot.browserProfile ? state.bots.filter((other) => other.browserProfile === bot.browserProfile).map((other) => other.name) : []), sameItems);
  const run = (request: Promise<{ sites: Site[] }>) => {
    setWorking(true);
    return request.then((answer) => { setSites(answer.sites.filter((entry) => entry.direct !== false)); setFailed(false); }, () => setFailed(true)).finally(() => setWorking(false));
  };
  useEffect(() => { void run(api(`/api/browser-sites?${new URLSearchParams({ bot: bot.id })}`, { background: true })); }, [bot.id]);
  const signOut = (site: string) => run(api("/api/browser-sites/sign-out", { method: "POST", body: JSON.stringify({ bot: bot.id, site }) }));
  return (
    <>
      {failed && <RowNote wrong>{t("botPanel.computer.sitesFailed")}</RowNote>}
      {sharedBy.length > 1 && Boolean(sites?.length) && <RowNote>{t("settings.sites.shared", { names: sharedBy.join(", ") })}</RowNote>}
      {sites?.map(({ site }) => (
        <StillRow key={site} label={site} data-bot-item={`site:${site}`}>
          <button type="button" disabled={working || Boolean(bot.busy)} aria-label={t("settings.sites.signOutOf", { site })} onClick={() => void signOut(site)} className={`${ROW_BUTTON} -me-2`}>{t("settings.sites.signOut")}</button>
        </StillRow>
      ))}
    </>
  );
}

function SignedInSites({ bot, onOpen }: { bot: Bot; onOpen: () => void }) {
  const config = useStoreSelector((state) => state.config), [importing, setImporting] = useState(false);
  const profile = config?.browserProfiles?.find((each) => each.id === bot.browserProfile), temporary = bot.browserProfile === "guest";
  const ownChrome = profile?.browser === "chrome" && config?.browserEngine?.myChrome === true;
  return (
    <RowGroup label={t("settings.sites.title")} data-bot-group="sites">
      {temporary || ownChrome ? <RowNote>{t(temporary ? "settings.profiles.temporaryHint" : "settings.profiles.myChromeHint")}</RowNote> : (
        <>
          {(!bot.browserProfile || profile) && <Sites bot={bot} />}
          <PanelRow data-bot-action="sign-in" label={t("botPanel.computer.signIn")} onClick={onOpen} />
          {cookieImportAvailable(config) && <PanelRow data-bot-action="import-sign-in" label={t("botSettings.simple.importLogin")} onClick={() => setImporting(true)} />}
          <CookieImportDialog open={importing} botId={bot.id} botName={bot.name} threadId={browserScope(config?.team, bot.threadId).threadId ?? null} site="" onClose={() => setImporting(false)} />
        </>
      )}
    </RowGroup>
  );
}

export function ComputerPage({ bot, derived }: BotPageContext) {
  const openComputer = useOpenComputer(bot), { options, current, usingNow, choosePlace, warning } = usePlaceChooser(bot, derived);
  const where = t("computer.simple.whereWorks", { name: bot.name });
  return (
    <>
      <PanelRow data-bot-action="open-computer" label={t("remoteDesktop.title", { name: bot.name })} value={t(bot.busy ? "mapComputer.state.working" : "mapComputer.state.asleep")} onClick={() => openComputer()} />
      <RowGroup label={where} data-bot-group="where">
        {/* The server keeps a bot's browser as it is while the bot works. */}
        <ChoiceRows name={where} value={current} onChoose={choosePlace}
          choices={options.filter((option) => !option.disabled || option.value === current).map(({ value, label, hint, disabled }) => ({ value, label, line: hint, disabled: disabled || (value === "browser" && Boolean(bot.busy) && !derived.browserAllowed) }))} />
        {usingNow && <RowNote>{t("computer.simple.usingNow", { place: usingNow })}</RowNote>}
      </RowGroup>
      {derived.browserEnabled && derived.desktopBrowser && <SignedInSites bot={bot} onOpen={() => openComputer("browser")} />}
      {warning}
    </>
  );
}
