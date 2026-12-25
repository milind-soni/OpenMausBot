import { useContext, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";

import { useSignIns } from "@/hooks/use-sign-ins";
import { reserveConnectionPage } from "@/lib/connector-oauth";
import { t } from "@/lib/i18n";
import { appName, namedConnections, ownAppSignIn, ownServerSignIn, readMyConnections, serverLabel, wantRow, type OwnApp, type OwnServer } from "@/lib/team-apps";
import { useTeamShell } from "@/lib/team-shell";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ChatRowsContext } from "../ChatRows";

const PILL = "inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink/[0.09] px-3 align-middle text-[14px] leading-5 text-ink hover:bg-ink/[0.14] outline-none focus-visible:outline-2 focus-visible:outline-focus touch:h-10 touch:px-4";
const KEY = "here";

const TEAM_PAGE = /\/team\/[^/?#]+(?:\/apps)?$/;

/** A message's link; one to the page where a bot sends this person to connect their own account is a Connect button. */
export const withConnect = (href: string, link: ReactNode, messageId?: string): ReactNode => (TEAM_PAGE.test(href) ? <ConnectLink href={href} messageId={messageId}>{link}</ConnectLink> : link);

function ConnectLink({ href, messageId, children }: { href: string; messageId?: string; children: ReactNode }) {
  const shell = useTeamShell();
  const here = useStoreSelector(({ config }) => {
    const team = config?.team, page = team?.cloudPage && `${team.cloudPage}/team/${encodeURIComponent(team.id)}`;
    return Boolean(page) && (href === page || href === `${page}/apps`);
  });
  return shell && here ? <ConnectHere messageId={messageId} /> : children;
}

/** The bot's "Connect your Gmail here", as a button that signs in from the chat. A sentence that names no single app, or
 * one that takes a key, opens the Apps page instead. */
export function ConnectHere({ messageId }: { messageId?: string }) {
  const dispatch = useStoreDispatch(), store = useStoreRef(), chat = useContext(ChatRowsContext);
  const [connected, setConnected] = useState(false);
  const named = useRef<OwnApp | OwnServer | null>(null);
  /** The bot goes on with what it was asked, unless somebody wrote since. */
  const done = () => {
    setConnected(true);
    const bot = store.state().bots.find((one) => one.id === chat?.botId), of = named.current;
    if (!bot || !of || !messageId || bot.threadId !== chat?.threadId || bot.yourAccess === "view") return;
    if (bot.messages.filter((message) => message.kind === "text").at(-1)?.id !== messageId) return;
    dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text: t("teamApps.connectedLine", { app: "slug" in of ? appName(of) : serverLabel(of.name) }) });
  };
  const openApps = () => {
    const at = named.current;
    wantRow(at && ("slug" in at ? `own:app:${at.slug}` : `own:mcp:${at.name}`));
    dispatch({ type: "togglePlugins", open: true, surface: "apps" });
  };
  const { states, start, cancel, busy, fail } = useSignIns((_key, how) => (how === "key" ? openApps() : done()));
  const state = states[KEY];
  const connect = async (sentence: string) => {
    const page = reserveConnectionPage();
    busy(KEY);
    try {
      const found = namedConnections(await readMyConnections(), sentence), open = found.filter((each) => !each.connected);
      const one = open.length === 1 ? open[0]! : null;
      named.current = open[0] ?? found[0] ?? null;
      if (one && !("offers" in one && one.offers === "key")) return await start(KEY, "slug" in one ? ownAppSignIn(one.slug) : ownServerSignIn(one.name), page);
      page.cancel();
      cancel(KEY);
      if (found.length && !open.length) done();
      else openApps();
    } catch (error) {
      page.cancel();
      fail(KEY, error instanceof Error ? error.message : String(error));
    }
  };
  if (connected) return <span role="status" data-connect-here="done" className="inline-flex items-center gap-1 align-middle text-ink-secondary"><Check size={15} aria-hidden="true" />{t("teamApps.connected")}</span>;
  if (state?.phase === "waiting" || state?.phase === "starting") {
    const blocked = state.phase === "waiting" ? state.url : undefined;
    return (
      <span data-connect-here="waiting" className="inline-flex flex-wrap items-center gap-2 align-middle">
        <span role="status" className="text-ink-secondary">{t(state.phase === "starting" ? "teamApps.starting" : blocked ? "teamApps.blocked" : "teamApps.waiting")}</span>
        {blocked && <a href={blocked} target="_blank" rel="noopener noreferrer" className={PILL}>{t("teamApps.openPage")}</a>}
        <button type="button" onClick={() => cancel(KEY)} className={PILL}>{t("common.cancel")}</button>
      </span>
    );
  }
  return (
    <span data-connect-here="" className="inline-flex flex-wrap items-center gap-2 align-middle">
      {state?.phase === "failed" && <span role="alert" className="text-ink-secondary">{state.reason || t("teamApps.notFinished")}</span>}
      <button type="button" onClick={(event) => void connect(event.currentTarget.closest("p, li")?.textContent ?? "")} className={PILL}>{t(state ? "common.tryAgain" : "connectors.action.connect")}</button>
    </span>
  );
}
