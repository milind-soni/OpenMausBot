import { useEffect, useId, useMemo, useRef, useState } from "react";
import { KeyRound, Search, User, Users } from "lucide-react";

import { searchCatalog } from "../../../shared/app-suggestions";
import { managedConnectorUnavailableReason } from "../../../shared/connector-availability";
import { slugMcpName } from "../../../shared/mcp-name";
import { useAddableApps } from "@/hooks/use-team-connections";
import { connectorDescription } from "@/lib/app-catalog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { readMcpPaste, type PastedRemoteServer } from "@/lib/mcp-paste";
import type { ConnectionScope, NewServer } from "@/lib/team-apps";
import { useStoreSelector } from "@/state/store-select";
import type { ToolkitCard } from "../ServiceIcon";
import { AppIcon } from "./AppRow";
import { ChoiceCard } from "./ChoiceCard";
import { FIELD, FIELD_LABEL, LIST_ROW, ROW_LINE, ROW_NAME } from "./look";
import { Sheet } from "./Sheet";

const SHOWN = 60;
const looksLikeAddress = (text: string) => /^(https?:\/\/|claude mcp add |\{)/i.test(text.trim());

/** The one server a pasted address, command or config block names, when it is reached by an address. */
function pastedServer(text: string, taken: readonly string[]): PastedRemoteServer | null {
  const read = readMcpPaste(text, taken);
  const server = read?.ok && read.servers.length === 1 ? read.servers[0]! : null;
  return server?.transport === "remote" && !server.urlGap && URL.canParse(server.url) ? server : null;
}

type Picked = { kind: "app"; card: ToolkitCard } | { kind: "server"; server: PastedRemoteServer };

export function AddAppSheet({ admin, taken, held, shared = false, onApp, onServer, onClose }: {
  admin: boolean;
  /** Names of the MCP servers already here. */
  taken: readonly string[];
  /** Apps that are connected already, by slug. */
  held: ReadonlySet<string>;
  /** Added for a bot, so one account that everyone's chats with it use is the first choice. */
  shared?: boolean;
  onApp: (card: ToolkitCard, scope: ConnectionScope) => void;
  onServer: (server: NewServer) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Picked | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const mode = useStoreSelector((state) => state.config?.composio?.mode) ?? "unavailable";
  const catalog = useAddableApps(admin);
  const address = looksLikeAddress(query);
  const server = useMemo(() => (address && admin ? pastedServer(query, taken) : null), [address, admin, query, taken]);
  const cards = useMemo(() => catalog && catalog !== "failed" ? catalog.cards.filter((card) => !managedConnectorUnavailableReason(mode, card.slug)) : null, [catalog, mode]);
  const shown = useMemo(() => {
    const open = (cards ?? []).filter((card) => !held.has(card.slug));
    return address ? [] : query.trim() ? searchCatalog(open, query, SHOWN) : open.slice(0, SHOWN);
  }, [cards, held, query, address]);
  useEffect(() => { if (!picked) field.current?.focus(); }, [picked]);

  if (picked) return <WhoSignsIn picked={picked} taken={taken} shared={shared} onBack={() => setPicked(null)} onApp={onApp} onServer={onServer} />;

  const pick = (card: ToolkitCard) => (admin ? setPicked({ kind: "app", card }) : onApp(card, "person"));
  const next = () => { if (server) setPicked({ kind: "server", server }); else if (query.trim() && shown[0]) pick(shown[0]); };
  const connected = !address && query.trim() ? searchCatalog((cards ?? []).filter((card) => held.has(card.slug)), query, 1)[0] : undefined;
  const note = address ? (server ? null : t(admin ? "teamApps.add.badAddress" : "teamApps.add.askAdmin"))
    : catalog === "failed" ? t("teamApps.add.failed")
      : !cards ? null
        : !cards.length ? t("teamApps.add.noApps")
          : shown.length ? null
            : connected ? t("teamApps.add.already", { app: connected.label }) : t(admin ? "teamApps.add.none" : "teamApps.add.noneOwn");
  return (
    <Sheet title={t("teamApps.add.title")} onClose={onClose} data={{ "data-add-app": "search" }}
      action={{ label: t("connectors.action.continue"), disabled: !server && !(query.trim() && shown.length), onPress: next }}>
      <div className="relative">
        <Search size={16} aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-ink-tertiary" />
        <input ref={field} value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t(admin ? "teamApps.add.search" : "teamApps.add.searchOwn")}
          placeholder={t(admin ? "teamApps.add.search" : "teamApps.add.searchOwn")} autoComplete="off" spellCheck={false} className={cn(FIELD, "ps-[34px]")} />
      </div>
      <div className="-mx-[9px] mt-3 h-[min(351px,44vh)] overflow-y-auto overscroll-contain">
        {server && <p className="px-[9px] pt-2 text-[14px] leading-5 text-ink-tertiary">{t("teamApps.add.found", { host: new URL(server.url).host })}</p>}
        {note && <p role="status" className="text-pretty px-[9px] pt-2 text-[14px] leading-5 text-ink-tertiary">{note}</p>}
        {shown.map((card) => (
          <button key={card.slug} type="button" data-add-card={card.slug} onClick={() => pick(card)} className={cn(LIST_ROW, "hover:bg-ink/[0.045]")}>
            <AppIcon slug={card.slug} label={card.label} listed={card} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={ROW_NAME}>{card.label}</span>
              <span className={ROW_LINE}>{connectorDescription(card)}</span>
            </span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}

function WhoSignsIn({ picked, taken, shared, onBack, onApp, onServer }: {
  picked: Picked;
  taken: readonly string[];
  shared: boolean;
  onBack: () => void;
  onApp: (card: ToolkitCard, scope: ConnectionScope) => void;
  onServer: (server: NewServer) => void;
}) {
  const server = picked.kind === "server" ? picked.server : null;
  const pastedKey = server?.headers[0];
  const [scope, setScope] = useState<ConnectionScope>(shared ? "team" : "person");
  const [name, setName] = useState(server?.name ?? "");
  const [keyed, setKeyed] = useState(Boolean(pastedKey));
  const [header, setHeader] = useState(pastedKey?.name ?? "Authorization");
  const [key, setKey] = useState(pastedKey?.value ?? "");
  const question = useId(), first = useRef<HTMLDivElement>(null);
  useEffect(() => { first.current?.querySelector<HTMLInputElement>("input:not([type=radio]), input:checked")?.focus(); }, []);
  const slug = slugMcpName(name);
  const clash = Boolean(server) && taken.includes(slug);
  const ready = !server || (Boolean(slug) && !clash && (!keyed || (key.trim().length >= 8 && Boolean(header.trim()))));

  const connect = () => {
    if (picked.kind === "app") return onApp(picked.card, scope);
    const value = key.trim(), bare = header.trim().toLowerCase() === "authorization" && !/^\w+\s/.test(value);
    const more = picked.server.headers.slice(1).map((each) => [each.name, each.value] as const);
    onServer({ name: slug, url: picked.server.url, type: picked.server.type, scope, headers: keyed ? { [header.trim()]: bare ? `Bearer ${value}` : value, ...Object.fromEntries(more) } : {} });
  };
  return (
    <Sheet title={picked.kind === "app" ? t("teamApps.add.connect", { app: picked.card.label }) : t("teamApps.add.server")} onClose={onBack} data={{ "data-add-app": "who" }}
      action={{ label: t("connectors.action.connect"), disabled: !ready, onPress: connect }}>
      <div ref={first}>
      {picked.kind === "app" ? <div className="flex justify-center pb-5"><AppIcon slug={picked.card.slug} label={picked.card.label} listed={picked.card} /></div> : (
        <div className="pb-5">
          <label className="block">
            <span className={cn(FIELD_LABEL, "block")}>{t("botSettings.simple.name")}</span>
            <input value={name} maxLength={32} onChange={(event) => setName(event.target.value)} autoComplete="off" spellCheck={false} aria-invalid={clash} className={cn(FIELD, "mt-1")} />
          </label>
          <p role={clash ? "alert" : undefined} className={cn("mt-1.5 truncate ps-2 text-[13px] leading-5", clash ? "text-danger" : "text-ink-tertiary")}>{clash ? t("teamApps.add.nameTaken") : picked.server.url}</p>
          {keyed ? (
            <div className="mt-3 flex gap-2">
              <label className="block w-[38%] shrink-0">
                <span className={cn(FIELD_LABEL, "block")}>{t("teamApps.key.header")}</span>
                <input value={header} onChange={(event) => setHeader(event.target.value)} autoComplete="off" spellCheck={false} className={cn(FIELD, "mt-1")} />
              </label>
              <label className="block min-w-0 flex-1">
                <span className={cn(FIELD_LABEL, "block")}>{t("teamApps.key.label")}</span>
                <input autoFocus={!pastedKey} type="password" value={key} onChange={(event) => setKey(event.target.value)} autoComplete="off" className={cn(FIELD, "mt-1")} />
              </label>
            </div>
          ) : (
            <button type="button" onClick={() => setKeyed(true)}
              className="mt-2 flex h-8 items-center gap-2 rounded-full px-2 text-[14px] leading-5 text-ink-secondary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:h-10">
              <KeyRound size={15} aria-hidden="true" />{t("teamApps.key.add")}
            </button>
          )}
        </div>
      )}
      <div role="radiogroup" aria-labelledby={question} className="@container">
        <p id={question} className={FIELD_LABEL}>{t("teamApps.add.who")}</p>
        <div className="mt-1.5 grid gap-3 @min-[340px]:grid-cols-2">
          <ChoiceCard group="app-scope" Icon={User} title={t("teamApps.add.each")} line={t("teamApps.add.eachLine")} chosen={scope === "person"} onChoose={() => setScope("person")} />
          <ChoiceCard group="app-scope" Icon={Users} title={t("teamApps.add.one")} line={t("teamApps.add.oneLine")} chosen={scope === "team"} onChoose={() => setScope("team")} />
        </div>
      </div>
      </div>
    </Sheet>
  );
}
