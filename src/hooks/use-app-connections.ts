import { useCallback, useMemo, useRef, useState } from "react";

import { useAppGrants } from "@/components/AppGrantPrompt";
import { openBotSettings } from "@/components/bot-panel/panel-link";
import { isRemoteMcpListing } from "@/components/mcp-draft";
import type { ToolkitCard } from "@/components/ServiceIcon";
import { forgetConnectedApps } from "@/lib/connected-apps";
import { reserveConnectionPage } from "@/lib/connector-oauth";
import { t } from "@/lib/i18n";
import {
  addServer, disconnectOwnApp, disconnectOwnServer, ownAppSignIn, ownServerSignIn, saveOwnKey, saveServerKey, serverLabel, settleServer, teamAppSignIn, teamServerSignIn, testServer,
  type ConnectionScope, type NewServer, type ServerAddress, type ServerStep,
} from "@/lib/team-apps";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useSignIns, type ReservedPage } from "./use-sign-ins";
import { useTeamConnections } from "./use-team-connections";

export interface Connection { mine: boolean; kind: "app" | "mcp"; id: string; label: string }
export interface RowNote { line: string; wrong: boolean }

export const connectionKey = ({ mine, kind, id }: Connection): string => `${mine ? "own" : "team"}:${kind}:${id}`;
const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
const scopeOf = (of: Connection): ConnectionScope => (of.mine ? "person" : "team");

export function useAppConnections(admin: boolean | null) {
  const { mine, team, failed, reload } = useTeamConnections(admin);
  const known = useRef(new Map<string, Connection>());
  /** Being added: listed until the server lists them itself. */
  const [adding, setAdding] = useState<Connection[]>([]);
  const [asking, setAsking] = useState<{ of: Connection; refused: boolean } | null>(null);
  const [notes, setNotes] = useState<Record<string, RowNote>>({});
  const note = useCallback((key: string, next: RowNote | null) => setNotes(({ [key]: _was, ...others }) => (next ? { ...others, [key]: next } : others)), []);
  const grants = useAppGrants({ status: team?.services ?? {}, emailConnected: null, inventoryReady: team?.complete === true });

  const dispatch = useStoreDispatch();
  const startingBot = useStoreSelector((state) => state.bots.find((bot) => bot.id === grants.startingBot)), fromBot = useRef(startingBot);
  fromBot.current = startingBot;
  const backToBot = () => {
    if (!fromBot.current) return;
    forgetConnectedApps();
    dispatch({ type: "togglePlugins", open: false });
    openBotSettings(dispatch, "access", { botId: fromBot.current.id, page: "apps" });
  };
  /** What was added for a bot is on for it, and the person goes back to it. */
  const connected = (of: Connection) => {
    const bot = fromBot.current;
    if (!of.mine && of.kind === "app") grants.appConnected(of.id, of.label);
    // A bot with no list of its own has every server.
    if (of.kind === "mcp" && bot?.mcpServers && !bot.mcpServers.includes(of.id)) dispatch({ type: "updateBot", botId: bot.id, patch: { mcpServers: [...bot.mcpServers, of.id] } });
    backToBot();
  };

  const signIns = useSignIns((key, how) => {
    const of = known.current.get(key);
    if (!of) return;
    if (how === "key") setAsking({ of, refused: false });
    else connected(of);
    void reload(true);
  });
  const { start, fail, busy, clear } = signIns;

  const listing = (id: string) => team?.servers.find((server) => server.name === id);
  const address = (id: string): ServerAddress | null => {
    const server = listing(id);
    return server && isRemoteMcpListing(server) ? { name: server.name, url: server.url, type: server.type } : null;
  };
  const target = ({ mine: own, kind, id }: Connection) => {
    if (kind === "mcp") return own ? ownServerSignIn(id) : teamServerSignIn(id);
    return own ? ownAppSignIn(id, mine?.apps.some((app) => app.slug === id) ? undefined : admin ? "admin" : "member") : teamAppSignIn(id);
  };
  const signIn = (of: Connection, page?: ReservedPage) => start(connectionKey(of), target(of), page);

  /** Asks a server how it stands and goes on from there: on, a sign-in, a key, or what went wrong. */
  const settle = async (of: Connection, page: ReservedPage | undefined, step: () => Promise<ServerStep>, keyed = false) => {
    const key = connectionKey(of);
    busy(key);
    try {
      const next = await step();
      if (next === "sign-in" && !keyed) { void reload(true); return void signIn(of, page); }
      page?.cancel();
      if (typeof next === "string") clear(key);
      else fail(key, next.failed);
      if (next === "key" || next === "sign-in") setAsking({ of, refused: keyed });
      if (next === "on") connected(of);
    } catch (error) {
      page?.cancel();
      fail(key, said(error));
    }
    void reload(true);
  };

  const connect = (of: Connection) => {
    known.current.set(connectionKey(of), of);
    note(connectionKey(of), null);
    if (of.kind === "mcp") {
      const server = listing(of.id);
      if (of.mine && mine?.mcp.find((each) => each.name === of.id)?.offers === "key") return setAsking({ of, refused: false });
      if (server && !server.enabled) return void settle(of, reserveConnectionPage(), () => settleServer(of.id, scopeOf(of)));
    }
    void signIn(of);
  };

  const remember = (of: Connection) => {
    known.current.set(connectionKey(of), of);
    setAdding((all) => [...all.filter((each) => connectionKey(each) !== connectionKey(of)), of]);
  };
  const addApp = (card: ToolkitCard, scope: ConnectionScope) => {
    const of: Connection = { mine: scope === "person", kind: "app", id: card.slug, label: card.label };
    remember(of);
    void signIn(of);
  };
  const addMcp = (server: NewServer) => {
    const of: Connection = { mine: server.scope === "person", kind: "mcp", id: server.name, label: serverLabel(server.name) };
    const keyed = Object.keys(server.headers).length > 0;
    remember(of);
    void settle(of, keyed ? undefined : reserveConnectionPage(), () => addServer(server), keyed);
  };

  /** Null once the key works; else what to say under it. */
  const saveKey = async (value: string): Promise<string | null> => {
    if (!asking) return null;
    const { of } = asking, server = address(of.id);
    try {
      if (server) await saveServerKey(server, scopeOf(of), value);
      else await saveOwnKey(of.id, value);
      const check = server ? await testServer(of.id) : null;
      if (check && !check.ok) return check.auth || check.reason === "keys" ? "" : check.error ?? "";
      await reload(true);
      connected(of);
      return null;
    } catch (error) { return said(error); }
  };

  const disconnectOwn = (of: Connection) => {
    const key = connectionKey(of);
    busy(key);
    note(key, null);
    void (of.kind === "app" ? disconnectOwnApp(of.id) : disconnectOwnServer(of.id))
      .then(() => reload(true), (error: unknown) => note(key, { line: said(error), wrong: true })).finally(() => clear(key));
  };
  const test = (of: Connection) => {
    const key = connectionKey(of);
    note(key, { line: t("teamApps.testing"), wrong: false });
    void testServer(of.id).then((check) => note(key, check.ok ? { line: check.tools?.length === 1 ? t("teamApps.worksOne") : t("teamApps.works", { count: check.tools?.length ?? 0 }), wrong: false } : { line: check.error || t("teamApps.notWorking"), wrong: true }),
      (error: unknown) => note(key, { line: said(error), wrong: true }));
  };

  const services = useMemo(() => Object.entries(team?.services ?? {}).filter(([, state]) => state.connected).map(([slug]) => slug), [team]);
  return {
    mine, team, failed, reload, connected: services, notes, states: signIns.states, cancel: signIns.cancel,
    /** The bot whose settings asked for an app, until one is connected; and going back there. */
    startingBot, backToBot,
    adding: adding.filter((of) => signIns.states[connectionKey(of)]),
    asking, stopAsking: () => setAsking(null), saveKey, connect, addApp, addMcp, disconnectOwn, test,
    /** The app whose bots someone asked to change, from the notice after connecting it. */
    botsAsked: grants.changing, stopBots: grants.dismiss,
  };
}
