import { useState } from "react";
import { Unplug } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { reserveConnectionPage } from "@/lib/connector-oauth";
import { githubManageUrl, githubSignIn, useGithubSignIn } from "@/lib/github-sign-in";
import { t } from "@/lib/i18n";
import { useReady } from "@/lib/once-ready";
import { useTeamRule } from "@/lib/team-rules";
import { AppIcon, AppRow } from "./AppRow";
import { TelegramConnection, useTelegram } from "../TelegramConnection";
import { GithubSheet } from "./AppSheets";

const WAIT_MS = 1_000;

/** The person's own GitHub and Telegram, which no list of connections holds, and whether their rows can be drawn with the
 * others: both are known, or took too long. */
export function useOwnExtras() {
  const github = useGithubSignIn(githubSignIn), telegram = useTelegram(true, 0);
  return { telegram, ready: useReady(github.phase !== "loading" && telegram.known, WAIT_MS) };
}

/** The person's own GitHub, which their bots' code work signs in with. */
export function GithubRow({ beside = false }: { /** The catalog's GitHub is listed too, so this one says what it is for. */ beside?: boolean }) {
  const store = githubSignIn, view = useGithubSignIn(store), status = view.status;
  const mayConnect = useTeamRule("connectApps");
  const [open, setOpen] = useState(false);
  if (!mayConnect && status?.state !== "signed-in") return null;
  if (view.phase === "hidden" || (view.phase === "loading" && !status)) return null;
  const row = { id: "github-sign-in", icon: <AppIcon slug="github" label="GitHub" />, name: beside ? t("teamApps.github.code") : "GitHub" };
  if (view.phase === "error") return <AppRow {...row} line={t("teamApps.loadFailed")} action={{ label: t("common.tryAgain"), onPress: () => void store.refresh() }} />;
  if (status?.state === "signed-in") {
    const manage = { key: "manage", label: t("githubSignIn.manage"), onSelect: () => void openExternalLink(githubManageUrl(status.source)) };
    return <AppRow {...row} line={`@${status.login}`} menu={[manage, ...(status.source === "cli" ? [] : [{ key: "disconnect", label: t("connectors.disconnect"), icon: <Unplug />, separatorBefore: true, onSelect: () => void store.signOut() }])]} />;
  }
  return <>
    <AppRow {...row} line={t(status?.state === "invalid" ? "teamApps.signedOut" : "teamApps.notConnected")}
      action={{ label: t(status?.state === "invalid" ? "teamApps.signInAgain" : "connectors.action.connect"), onPress: () => setOpen(true) }} />
    {open && <GithubSheet onClose={() => setOpen(false)} />}
  </>;
}

/** The person's own Telegram account, where MausBot can be written to. */
export function TelegramRow({ telegram: { status, update } }: { telegram: ReturnType<typeof useTelegram> }) {
  const [open, setOpen] = useState(false);
  if (!status) return null;
  const connected = status.state === "connected";
  const label = t(open ? "common.close" : connected ? "teamApps.manage" : "connectors.action.connect");
  return <>
    <AppRow id="telegram" icon={<AppIcon slug="telegram" label="Telegram" />} name="Telegram"
      line={connected ? status.account ?? t("teamApps.connected") : t("teamApps.notConnected")}
      action={open && !connected ? undefined : { label, onPress: () => setOpen(!open) }} />
    {open && <li className="px-[9px] pb-3 ps-[57px]">
      <TelegramConnection onClose={() => setOpen(false)} status={status} update={update} openUrl={async (url) => {
        const page = reserveConnectionPage();
        try { if (!await page.open(url)) throw new Error(); } finally { page.cancel(); }
      }} />
    </li>}
  </>;
}
