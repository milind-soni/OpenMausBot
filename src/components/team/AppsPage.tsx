import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot as BotIcon, Plus, Trash2, Unplug, Zap } from "lucide-react";

import { connectionKey, useAppConnections, type Connection } from "@/hooks/use-app-connections";
import { accountToReconnect, hasActiveConnection } from "@/lib/connector-status";
import { t } from "@/lib/i18n";
import { serverHost, useMcpServers } from "@/lib/mcp-servers";
import { appName, disconnectTeamApp, needsSignInAgain, removeServer, serverLabel, takeWantedRow, type OwnApp, type OwnServer } from "@/lib/team-apps";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStoreSelector } from "@/state/store-select";
import { isRemoteMcpListing, type McpServerListing } from "../mcp-draft";
import type { SidebarMenuItem } from "../SidebarPopoverMenu";
import { AddAppSheet } from "./AddAppSheet";
import { AppIcon, AppRow, ServerIcon, signingInRow, type RowAction } from "./AppRow";
import { AppBotsSheet, AppKeySheet, RemoveAppSheet, type BotsTarget } from "./AppSheets";
import { ListPage, LoadingRows } from "./ListPage";
import { GROUP_LABEL, HEADER_BUTTON } from "./look";
import { GithubRow, TelegramRow, useOwnExtras } from "./OwnExtras";

interface Named { name: string; row: ReactNode }
const byName = (rows: Named[]) => rows.sort((a, b) => a.name.localeCompare(b.name)).map(({ row }) => row);

export function AppsPage() {
  const admin = useOwnerOrAdmin();
  const teamName = useStoreSelector((state) => state.config?.team?.name ?? "");
  const page = useAppConnections(admin);
  const { mine, team } = page, extras = useOwnExtras();
  const [adding, setAdding] = useState(false);
  const [bots, setBots] = useState<BotsTarget | null>(null);
  const [removing, setRemoving] = useState<Connection | null>(null);
  const forBot = page.startingBot?.id;
  useEffect(() => { if (forBot) setAdding(true); }, [forBot]);
  const loaded = mine !== null && (!admin || team !== null || page.failed) && extras.ready;
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const key = loaded && takeWantedRow(), around = list.current;
    const wanted = key && around?.querySelector(`[data-app-row="${CSS.escape(key)}"]`);
    if (!wanted || !around) return;
    const row = wanted.getBoundingClientRect(), view = around.getBoundingClientRect();
    around.scrollTop += row.top - view.top - (view.height - row.height) / 2;
    wanted.querySelector("button")?.focus({ preventScroll: true });
  }, [loaded]);

  const removed = useRef(false);
  useEffect(() => {
    if (!removed.current) return;
    removed.current = false;
    if (document.activeElement === document.body) list.current?.focus({ preventScroll: true });
  }, [removing]);

  const newest = page.adding.map(connectionKey).at(-1);
  useEffect(() => {
    if (newest) list.current?.querySelector(`[data-app-row="${CSS.escape(newest)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [newest]);

  const row = (of: Connection, how: { line: string; action?: RowAction; menu?: SidebarMenuItem[]; host?: string | null }): Named => {
    const key = connectionKey(of), note = page.notes[key];
    const now = signingInRow(page.states[key], { again: () => page.connect(of), cancel: () => page.cancel(key) });
    return { name: of.label, row: <AppRow key={key} id={key} name={of.label} icon={of.kind === "app" ? <AppIcon slug={of.id} label={of.label} /> : <ServerIcon name={of.id} host={how.host ?? null} />}
      line={note?.line ?? how.line} live={Boolean(note)} wrong={note?.wrong} action={how.action} menu={how.menu} {...now} /> };
  };
  const connectIt = (of: Connection, label: string): RowAction => ({ label, onPress: () => page.connect(of) });
  const removal = (of: Connection, label: string): SidebarMenuItem => ({ key: "remove", label, icon: of.kind === "app" ? <Unplug /> : <Trash2 />, separatorBefore: true, onSelect: () => setRemoving(of) });

  const ownRow = (each: OwnApp | OwnServer) => {
    const of: Connection = "slug" in each ? { mine: true, kind: "app", id: each.slug, label: appName(each) } : { mine: true, kind: "mcp", id: each.name, label: serverLabel(each.name) };
    const again = needsSignInAgain(each), stuck = "slug" in each && !each.connected && mine?.ownApps === "needs-key";
    const account = "accounts" in each ? each.accounts?.find((one) => /^active$/i.test(one.status))?.alias : null;
    const menu: SidebarMenuItem[] = [
      ...(each.connected ? [{ key: "disconnect", label: t("connectors.disconnect"), icon: <Unplug />, onSelect: () => page.disconnectOwn(of) }] : []),
      ...(admin && of.kind === "mcp" ? [removal(of, t("teamApps.removeForAll"))] : []),
    ];
    return row(of, {
      host: "host" in each ? each.host : null, menu,
      line: each.connected ? account || t("teamApps.connected") : t(stuck ? "teamApps.needsKey" : again ? "teamApps.signedOut" : "teamApps.notConnected"),
      action: each.connected || stuck ? undefined : connectIt(of, t(again ? "teamApps.signInAgain" : "offers" in each && each.offers === "key" ? "teamApps.key.add" : "connectors.action.connect")),
    });
  };

  const teamApp = (slug: string) => {
    const state = team!.services[slug]!, of: Connection = { mine: false, kind: "app", id: slug, label: appName({ slug }) };
    const active = hasActiveConnection(state);
    return row(of, {
      line: active ? state.accounts?.find((one) => /^active$/i.test(one.status))?.alias || t("teamApps.connected") : t("teamApps.signedOut"),
      action: active ? undefined : connectIt(of, t("teamApps.signInAgain")),
      menu: [...(active ? [{ key: "bots", label: t("teamApps.whichBots"), icon: <BotIcon />, onSelect: () => setBots({ kind: "app" as const, id: slug, label: of.label }) }] : []), removal(of, t("connectors.disconnect"))],
    });
  };
  const teamServer = (server: McpServerListing) => {
    const of: Connection = { mine: false, kind: "mcp", id: server.name, label: serverLabel(server.name) };
    const remote = isRemoteMcpListing(server) ? server : null, out = remote?.auth === "needs-sign-in", host = remote && serverHost(remote.url);
    return row(of, {
      host, line: out ? t("teamApps.signedOut") : server.enabled ? host ?? t("teamApps.connected") : t("teamApps.off"),
      action: out ? connectIt(of, t("teamApps.signIn")) : server.enabled ? undefined : connectIt(of, t("teamApps.turnOn")),
      menu: [
        ...(server.enabled ? [{ key: "bots", label: t("teamApps.whichBots"), icon: <BotIcon />, onSelect: () => setBots({ kind: "mcp" as const, id: server.name, label: of.label }) }] : []),
        { key: "test", label: t("teamApps.test"), icon: <Zap />, onSelect: () => page.test(of) },
        ...(server.managedBy ? [] : [removal(of, t("teamApps.remove"))]),
      ],
    });
  };

  const servers = (team?.servers ?? []).filter((server) => !server.bot && (server.scope !== "person" || !isRemoteMcpListing(server)));
  const slugs = Object.entries(team?.services ?? {}).filter(([, state]) => !state.own && (hasActiveConnection(state) || accountToReconnect(state))).map(([slug]) => slug);
  const listed = new Set([
    ...(mine?.apps ?? []).map((app) => `own:app:${app.slug}`), ...(mine?.mcp ?? []).map((server) => `own:mcp:${server.name}`),
    ...slugs.map((slug) => `team:app:${slug}`), ...servers.map((server) => `team:mcp:${server.name}`),
  ]);
  const coming = (own: boolean) => page.adding.filter((of) => of.mine === own && !listed.has(connectionKey(of))).map((of) => row(of, { line: "" }));

  const named = (id: string, name: string, icon: ReactNode): Named => ({ name, row: <AppRow key={id} id={id} name={name} icon={icon} /> });
  const ours = byName(admin ? [...slugs.map(teamApp), ...servers.map(teamServer), ...coming(false)] : [
    ...(mine?.shared?.apps ?? []).map((app) => named(`team:app:${app.slug}`, appName(app), <AppIcon slug={app.slug} label={appName(app)} />)),
    ...(mine?.shared?.mcp ?? []).map((name) => named(`team:mcp:${name}`, serverLabel(name), <ServerIcon name={name} host={null} />)),
  ]);
  const held = new Set([...(mine?.apps ?? []).map((app) => app.slug), ...slugs, ...(mine?.shared?.apps ?? []).map((app) => app.slug)]);
  const asked = page.botsAsked ? { kind: "app" as const, id: page.botsAsked, label: appName({ slug: page.botsAsked }) } : null;

  return (
    <ListPage data-apps-page="" title={t("sidebar.nav.apps")} scroll={list} body={{ tabIndex: -1, className: "outline-none!" }}
      end={loaded && (admin || mine.canAddApps) && <button type="button" data-apps-add="" onClick={() => setAdding(true)} className={HEADER_BUTTON}><Plus size={16} aria-hidden="true" />{t("teamApps.add")}</button>}>
      {page.failed && <Failed onAgain={() => void page.reload(true)} />}
      {!loaded && !page.failed && <LoadingRows label={t("sidebar.nav.apps")} />}
      {loaded && <Group label={t("teamApps.yours")} line={t("teamApps.yoursLine")}>
        {byName([
          ...[...mine.apps, ...mine.mcp].map(ownRow), ...coming(true),
          { name: "GitHub", row: <GithubRow key="github" beside={[...listed, ...page.adding.map(connectionKey)].includes("own:app:github")} /> },
          { name: "Telegram", row: <TelegramRow key="telegram" telegram={extras.telegram} /> },
        ])}
      </Group>}
      {loaded && (ours.length > 0 || team) && <Group label={t("teamApps.teams", { team: teamName })} line={ours.length ? t("teamApps.teamsLine") : t("teamApps.teamsEmpty")}>{ours}</Group>}
      {adding && loaded && <AddAppSheet admin={admin === true} taken={(team?.servers ?? []).map((server) => server.name)} held={held} shared={Boolean(forBot)} onClose={() => { setAdding(false); page.backToBot(); }}
        onApp={(card, scope) => { setAdding(false); page.addApp(card, scope); }} onServer={(server) => { setAdding(false); page.addMcp(server); }} />}
      {page.asking && <AppKeySheet app={page.asking.of.label} shared={!page.asking.of.mine} refused={page.asking.refused} onSave={page.saveKey} onClose={page.stopAsking} />}
      {(bots ?? asked) && <BotsOf target={(bots ?? asked)!} connected={page.connected} onClose={() => { setBots(null); page.stopBots(); }} />}
      {removing && <RemoveAppSheet app={removing.label} title={t(removing.kind === "app" ? "teamApps.disconnectTitle" : "teamApps.removeTitle", { app: removing.label })}
        action={t(removing.kind === "app" ? "connectors.disconnect" : "teamApps.remove")} line={t(removing.mine ? "teamApps.removeOwnLine" : "teamApps.removeLine")}
        onConfirm={() => (removing.kind === "app" ? disconnectTeamApp(removing.id) : removeServer(removing.id)).then(() => { removed.current = true; return page.reload(true); })} onClose={() => setRemoving(null)} />}
    </ListPage>
  );
}

function BotsOf({ target, connected, onClose }: { target: BotsTarget; connected: readonly string[]; onClose: () => void }) {
  const { servers } = useMcpServers();
  return <AppBotsSheet target={target} connected={connected} servers={servers ?? []} onClose={onClose} />;
}

function Group({ label, line, children }: { label: string; line: string; children: ReactNode }) {
  return (
    <section aria-label={label}>
      <h2 className={GROUP_LABEL}>{label}</h2>
      <p className="text-pretty px-[9px] text-[13px] leading-5 text-ink-tertiary">{line}</p>
      <ul className="mt-2 flex flex-col">{children}</ul>
    </section>
  );
}

function Failed({ onAgain }: { onAgain: () => void }) {
  return (
    <p role="alert" className="px-[9px] text-[14px] leading-5 text-ink-secondary">{t("teamApps.loadFailed")}{" "}
      <button type="button" onClick={onAgain} className="rounded text-ink underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10">{t("common.tryAgain")}</button>
    </p>
  );
}
