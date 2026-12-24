import { useEffect, useMemo, useState } from "react";

import { botAppScope } from "@/lib/bot-app-access";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";
import type { ConnectorScope } from "../../../shared/connector-scopes";
import { EMAIL_SLUG, type EmailStatus } from "../../../shared/email";
import { preloadConnectedApps, type ConnectorInventory } from "@/lib/connected-apps";
import type { ConnectorAccount } from "@/lib/connector-status";
import type { ToolkitCard } from "../ServiceIcon";
import { cardsBySlug, loadAppCards, onAppCatalog } from "@/lib/app-catalog-cache";
import { placeKeyOf, type PlaceKey } from "../../../shared/place-ids";

export { loadAppCards };

export interface BotApp {
  slug: string;
  label: string;
  blurb: string;
  card: Pick<ToolkitCard, "logo" | "domain" | "label">;
  scope: ConnectorScope | null;
  /** the app's connected accounts, when the inventory lists them */
  accounts?: ConnectorAccount[];
}

export interface BotApps {
  phase: "loading" | "ready" | "unknown";
  apps: BotApp[];
  connectedSlugs: string[];
}

function slugLabel(slug: string): string {
  return slug.charAt(0).toUpperCase() + slug.slice(1).replace(/[_-]+/g, " ");
}

/** Email is connected natively, not through the Composio inventory, so it brings its own card. */
export function emailAppCard(): Pick<ToolkitCard, "logo" | "domain" | "label"> & { blurb: string } {
  return { logo: null, domain: null, label: t("email.title"), blurb: t("email.description") };
}

type AppAccess = Pick<Bot, "composio" | "connectorScopes" | "connectorTools"> & { id?: string };

/** Where there is no bot: every app's access is off, so it lists none. */
export const NO_APP_ACCESS: AppAccess = { composio: false };

export function botAppsFrom(
  bot: AppAccess,
  inventory: ConnectorInventory | null,
  cards: ReadonlyMap<string, ToolkitCard>,
  email: EmailStatus | null = null,
): BotApps {
  if (!inventory) return { phase: "loading", apps: [], connectedSlugs: [] };
  if (!inventory.authoritative) return { phase: "unknown", apps: [], connectedSlugs: [] };
  const connectedSlugs = Object.entries(inventory.services)
    .filter(([, status]) => status.connected)
    .map(([slug]) => slug);
  if (email?.state === "connected" && !connectedSlugs.includes(EMAIL_SLUG)) connectedSlugs.push(EMAIL_SLUG);
  connectedSlugs.sort((a, b) => a.localeCompare(b));
  const apps = connectedSlugs.map((slug) => {
    if (slug === EMAIL_SLUG && email?.state === "connected") {
      const { blurb, ...card } = emailAppCard();
      return { slug, label: card.label, blurb, card, scope: botAppScope(bot, slug) };
    }
    const card = cards.get(slug);
    const label = card?.label ?? slugLabel(slug);
    return {
      slug,
      label,
      blurb: card?.blurb ?? "",
      card: { logo: card?.logo ?? null, domain: card?.domain ?? null, label },
      scope: botAppScope(bot, slug),
      accounts: inventory.services[slug]?.accounts ?? [],
    };
  });
  return { phase: "ready", apps, connectedSlugs };
}

/** The apps plus whether this lookup's inventory, app catalog and Email requests have answered (or failed); the values alone
 * can't tell pending from failed, and an inventory kept from an earlier lookup is not this lookup's answer. */
export interface BotAppsState extends BotApps {
  inventorySettled: boolean;
  cardsSettled: boolean;
  emailSettled: boolean;
}

/** `load` false skips the requests until it turns true (the settings search loads apps only once someone searches). */
/** The apps connected at the place a bot of another place open in place lives on, as that place lists them. */
async function placeConnectedApps(place: PlaceKey): Promise<ConnectorInventory> {
  try {
    const answer = await api<{ services?: ConnectorInventory["services"]; credentialStore?: string; inventoryComplete?: boolean }>(`/api/places/${place}/connected-apps`, { background: true });
    return { services: answer.services ?? {}, authoritative: answer.credentialStore !== "unavailable" && answer.inventoryComplete !== false };
  } catch {
    return { services: {}, authoritative: false };
  }
}

export function useBotApps(bot: AppAccess, load = true): BotAppsState {
  const place = bot.id ? placeKeyOf(bot.id) : null;
  const [inventory, setInventory] = useState<ConnectorInventory | null>(null);
  const [cards, setCards] = useState<ReadonlyMap<string, ToolkitCard>>(() => new Map());
  const [email, setEmail] = useState<EmailStatus | null>(null);
  const [inventorySettled, setInventorySettled] = useState(false);
  const [cardsSettled, setCardsSettled] = useState(false);
  const [emailSettled, setEmailSettled] = useState(false);

  useEffect(() => {
    if (!load) return;
    let cancelled = false;
    setInventorySettled(false);
    setCardsSettled(false);
    setEmailSettled(false);
    void (place ? placeConnectedApps(place) : preloadConnectedApps()).then((result) => {
      if (cancelled) return;
      setInventory(result);
      setInventorySettled(true);
    });
    void loadAppCards().then((result) => {
      if (cancelled) return;
      setCards(result);
      setCardsSettled(true);
    });
    const stopCatalog = onAppCatalog((catalog) => setCards(cardsBySlug(catalog)));
    // Email is this computer's own connection: a bot of another place has its place's, among its connected apps.
    if (place) setEmailSettled(true);
    else void api("/api/email")
      .then((result: EmailStatus) => { if (!cancelled) setEmail(result); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setEmailSettled(true); });
    return () => {
      cancelled = true;
      stopCatalog();
    };
  }, [load, place]);

  const apps = useMemo(() => botAppsFrom(bot, inventory, cards, email), [bot, inventory, cards, email]);
  return { ...apps, inventorySettled, cardsSettled, emailSettled };
}
