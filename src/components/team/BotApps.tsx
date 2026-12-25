import { Plus } from "lucide-react";

import { appSwitchPatch } from "@/lib/bot-app-access";
import { t } from "@/lib/i18n";
import { mcpServersForBot, mcpServersOfBot, mcpSwitch, useMcpServers } from "@/lib/mcp-servers";
import { serverLabel } from "@/lib/team-apps";
import { useStoreDispatch } from "@/state/store-select";
import { connectAppFromBot } from "../AppGrantPrompt";
import { useBotApps } from "../bot-settings/useBotApps";
import { ServiceIcon, type IconCard } from "../ServiceIcon";
import { appCard, serverCard } from "./AppRow";
import type { BotPageContext } from "./BotPanelHome";
import { PanelRow, RowNote, SwitchRow } from "./PanelRows";

interface Item { key: string; label: string; icon: IconCard; on: boolean; line?: string; toggle: () => void }

/** Everything connected and on for the team that this bot may use, in one list; what does not start for it comes first. */
export function AppsPage({ bot, derived }: BotPageContext) {
  const dispatch = useStoreDispatch(), apps = useBotApps(bot), { servers: all, error } = useMcpServers(true);
  const { patch, canUseConnectedApps } = derived;
  if (apps.phase === "loading" || (!all && !error)) return null;
  const servers = mcpServersOfBot(all ?? [], bot.id).filter((server) => server.enabled), mounted = new Set(mcpServersForBot(servers, bot.mcpServers, bot.id).map((server) => server.name));
  const items: Item[] = [
    ...(canUseConnectedApps ? apps.apps : []).map((app): Item => ({
      key: `app:${app.slug}`, label: app.label, icon: appCard(app.slug, app.label, app.card), on: app.scope !== null,
      toggle: () => patch(appSwitchPatch(bot, apps.connectedSlugs, app.slug, app.scope === null)),
    })),
    ...servers.map((server): Item => ({
      key: `mcp:${server.name}`, label: serverLabel(server.name), icon: serverCard(server.name, server.host ?? null), on: mounted.has(server.name),
      ...(server.offFor?.includes(bot.id) ? { line: t("botPanel.apps.notStarting") } : {}),
      toggle: () => patch({ mcpServers: mcpSwitch(servers, bot.mcpServers, server.name) }),
    })),
  ].sort((a, b) => Number(Boolean(b.line)) - Number(Boolean(a.line)) || a.label.localeCompare(b.label));
  const note = !canUseConnectedApps && apps.connectedSlugs.length > 0 ? t("botSettings.simple.appsCannot", { name: bot.name }) : apps.phase === "unknown" || error ? t("botSettings.simple.appsUnknown") : null;
  return (
    <div className="flex flex-col">
      {note && <RowNote>{note}</RowNote>}
      {items.map(({ key, label, icon, on, line, toggle }) => (
        <SwitchRow key={key} data-bot-item={key} label={label} line={line} wrong={Boolean(line)} icon={<ServiceIcon card={icon} className="size-7 shrink-0 rounded-lg [&:is(img)]:p-[3px]" />}
          name={t("botSettings.simple.appToggle", { name: bot.name, app: label })} checked={on} onChange={toggle} />
      ))}
      <PanelRow data-bot-action="connect-app" icon={items.length > 0 ? <Plus size={16} aria-hidden="true" className="text-ink-secondary" /> : undefined}
        label={t(items.length > 0 ? "botPanel.apps.connectAnother" : "botPanel.apps.connect")} onClick={() => connectAppFromBot(dispatch, bot.id)} />
    </div>
  );
}
