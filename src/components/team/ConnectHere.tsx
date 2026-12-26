import { useContext, useRef, useState } from "react";
import { Check } from "lucide-react";

import { useSignIns } from "@/hooks/use-sign-ins";
import { t } from "@/lib/i18n";
import { appName, namedConnections, NeedsKey, ownAppSignIn, ownServerSignIn, readMyConnections, serverLabel, signInAfter, wantRow, type OwnApp, type OwnServer } from "@/lib/team-apps";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch } from "@/state/store-select";
import { CONNECT_PILL as PILL, CONNECT_SPOT as SPOT } from "../ChatLinks";
import { ChatRowsContext } from "../ChatRows";

const KEY = "here";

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
  const { states, start, cancel } = useSignIns((_key, how) => (how === "connected" ? done() : openApps()));
  const state = states[KEY];
  const connect = (sentence: string) => start(KEY, signInAfter(async () => {
    const found = namedConnections(await readMyConnections(), sentence), open = found.filter((each) => !each.connected);
    const one = open.length === 1 ? open[0]! : null;
    named.current = open[0] ?? found[0] ?? null;
    if (found.length && !open.length) return null;
    if (!one || ("offers" in one && one.offers === "key")) throw new NeedsKey();
    return "slug" in one ? ownAppSignIn(one.slug) : ownServerSignIn(one.name);
  }));
  if (connected) return <span role="status" data-connect-here="done" className="inline-flex items-center gap-1 align-middle text-ink-secondary"><Check size={15} aria-hidden="true" />{t("teamApps.connected")}</span>;
  if (state?.phase === "waiting" || state?.phase === "starting") {
    const blocked = state.phase === "waiting" ? state.url : undefined;
    return (
      <span data-connect-here="waiting" className={SPOT}>
        <span role="status" className="text-ink-secondary">{t(state.phase === "starting" ? "teamApps.starting" : blocked ? "teamApps.blocked" : "teamApps.waiting")}</span>
        {blocked && <a href={blocked} target="_blank" rel="noopener noreferrer" className={PILL}>{t("teamApps.openPage")}</a>}
        <button type="button" onClick={() => cancel(KEY)} className={PILL}>{t("common.cancel")}</button>
      </span>
    );
  }
  return (
    <span data-connect-here="" className={SPOT}>
      {state?.phase === "failed" && <span role="alert" className="text-ink-secondary">{state.reason || t("teamApps.notFinished")}</span>}
      <button type="button" onClick={(event) => void connect(event.currentTarget.closest("p, li")?.textContent ?? "")} className={PILL}>{t(state ? "common.tryAgain" : "connectors.action.connect")}</button>
    </span>
  );
}
