import { Blocks, Clapperboard, CreditCard, Mail, NotebookText, PhoneCall, RadioTower, Share2, Smartphone, WandSparkles, type LucideIcon } from "lucide-react";

import adplugLogo from "@/assets/adplug/logo.png";
import bubblavLogo from "@/assets/bubblav/logo.png";
import hindsightLogo from "@/assets/hindsight/logo.png";
import klingAiLogo from "@/assets/kling-ai/logo.png";
import poppyLogo from "@/assets/poppy/logo.png";
import whopLogo from "@/assets/whop/logo.png";
import type { LocaleKey } from "@/locales";
import { googleService } from "../../shared/google-mcp";
import { POSTIZ_SERVER } from "../../shared/postiz";

export interface HostedMcpApp {
  /** The card's id (`data-app-tile`) and the name the server is added under (then `-2`, `-3`…): a valid server name. */
  readonly id: string;
  /** The service's own name, never translated. */
  readonly label: string;
  /** Its official hosted MCP endpoint. A server is this app only at exactly this address, over streamable HTTP. */
  readonly url: string;
  /** A service with no browser sign-in takes a key the person pastes, sent as `Authorization: Bearer`; `url` is where
   * they make one. Without it the card signs in with browser OAuth. */
  readonly key?: { readonly url: string };
  /** Its licensed logo, or a neutral lucide glyph when the service publishes none we may ship. */
  readonly icon: { readonly image: string } | { readonly glyph: LucideIcon };
  readonly description: LocaleKey;
  /** What signing in grants, and who owns the service's own approvals. Shown on the card and on the server's row. */
  readonly notice: LocaleKey;
  /** Search words besides the label and the description. */
  readonly keywords: string;
  /** A paying partner: labelled Partner, and offered in the Apps page's Suggested section. */
  readonly partner?: true;
  /** The catalog category the card also shows under, as a word the catalog's own name for it starts with. */
  readonly category?: string;
  /** Where someone without an account makes one, linked from the card until it connects. */
  readonly signUp?: string;
}

/** AdPlug's tracked sign-up page for this partnership, tagged with the place it was opened from so AdPlug can count each. */
const adplugSignUp = (place: "apps" | "popup") =>
  `https://www.adplug.app/?utm_source=MausBot&utm_medium=app&utm_campaign=partnership&utm_content=${place}`;
/** Linked from every AdPlug card in Apps. */
export const ADPLUG_SIGN_UP = adplugSignUp("apps");
/** Linked from AdPlug's one-time partner card. */
export const ADPLUG_OFFER_SIGN_UP = adplugSignUp("popup");

/** Poppy's tracked sign-up page for this partnership. */
export const POPPY_SIGN_UP = "https://getpoppy.ai/?utm_source=MausBot&utm_medium=app&utm_campaign=partnership&utm_content=apps";

/** Hindsight's tracked sign-up page for this partnership. */
export const HINDSIGHT_SIGN_UP = "https://hindsight.ai/?utm_source=MausBot&utm_medium=app&utm_campaign=partnership&utm_content=apps";

/** The hosted MCP apps with a one-click card in Plugins. Adding one is adding a row: its card, Connect, Disconnect and
 * Bot access, its row in the MCP list, search, the Connected filter and the count all derive from this table. */
export const HOSTED_MCP_APPS = [
  // AdPlug, Poppy and Hindsight are partners: AdPlug's all-platforms card leads the list. AdPlug supplies its logo for its cards
  // (src/assets/adplug/README.md); each is one of its hosted MCP endpoints, and the others sit at the end of the table.
  {
    id: "adplug",
    label: "AdPlug Ads",
    partner: true,
    url: "https://api.adplug.app/mcp",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplug.description",
    notice: "adplug.notice",
    keywords: "ppc paid ads advertising ad accounts google ads adwords meta ads facebook ads instagram ads linkedin ads microsoft ads microsoft advertising bing ads reddit ads paid search paid social sem campaigns ad spend budgets roas cpa cpc ctr conversions search terms keywords negative keywords audiences reports agency marketing mcp",
  },
  // Poppy is a partner too, so its card follows AdPlug's. Poppy's logo is used under
  // the partnership (src/assets/poppy/README.md).
  {
    id: "poppy",
    label: "Poppy",
    partner: true,
    url: "https://api.getpoppy.ai/api/mcp",
    icon: { image: poppyLogo },
    category: "marketing",
    signUp: POPPY_SIGN_UP,
    description: "poppy.description",
    notice: "poppy.notice",
    keywords: "poppy viral content social media posts instagram tiktok youtube linkedin facebook x twitter reels shorts scripts captions carousels schedule publish creator marketing trends outliers analytics ads",
  },
  // Hindsight is our memory partner, so its card follows Poppy's. Its logo is supplied by Hindsight for this
  // integration (src/assets/hindsight/README.md).
  {
    id: "hindsight",
    label: "Hindsight",
    partner: true,
    url: "https://api.hindsight.ai/mcp",
    icon: { image: hindsightLogo },
    signUp: HINDSIGHT_SIGN_UP,
    description: "hindsight.description",
    notice: "hindsight.notice",
    keywords: "hindsight memory remember recall retain reflect notes knowledge long-term bank banks",
  },
  {
    id: "whop",
    label: "Whop",
    url: "https://mcp.whop.com/mcp",
    icon: { image: whopLogo },
    description: "whop.description",
    notice: "whop.notice",
    keywords: "whop checkout memberships",
  },
  {
    id: "agentcard",
    label: "Agentcard",
    url: "https://mcp.agentcard.sh/mcp",
    // Agentcard's packages are "SEE LICENSE IN LICENSE" and it publishes no logo licence, so a neutral glyph stands in.
    icon: { glyph: CreditCard },
    description: "agentcard.description",
    notice: "agentcard.notice",
    keywords: "agentcard agent card opencommerce shopping payments buy virtual debit card",
  },
  // None of these four publishes a logo licence we have checked, so neutral glyphs stand in.
  {
    id: "agentmail",
    label: "AgentMail",
    url: "https://mcp.agentmail.to/mcp",
    icon: { glyph: Mail },
    description: "agentmail.description",
    notice: "agentmail.notice",
    keywords: "agentmail email inbox mail address send reply",
  },
  {
    id: "vapi",
    label: "Vapi",
    url: "https://mcp.vapi.ai/mcp",
    key: { url: "https://dashboard.vapi.ai" },
    icon: { glyph: PhoneCall },
    description: "vapi.description",
    notice: "vapi.notice",
    keywords: "vapi phone call calls voice dial assistant",
  },
  {
    id: "telnyx",
    label: "Telnyx",
    url: "https://api.telnyx.com/v2/mcp",
    key: { url: "https://portal.telnyx.com/#/api-keys" },
    icon: { glyph: RadioTower },
    description: "telnyx.description",
    notice: "telnyx.notice",
    keywords: "telnyx phone number numbers sms text call calls international",
  },
  {
    id: "agentphone",
    label: "AgentPhone",
    url: "https://mcp.agentphone.ai/mcp",
    icon: { glyph: Smartphone },
    description: "agentphone.description",
    notice: "agentphone.notice",
    keywords: "agentphone phone number sms text call calls",
  },
  {
    id: "bubblav",
    label: "BubblaV",
    url: "https://www.bubblav.com/mcp",
    icon: { image: bubblavLogo },
    description: "bubblav.description",
    notice: "bubblav.notice",
    keywords: "bubblav chatbot chat widget website customer support service knowledge base conversations leads analytics",
  },
  {
    id: "higgsfield",
    label: "Higgsfield",
    url: "https://mcp.higgsfield.ai/mcp",
    // Higgsfield publishes no logo licence we have checked, so a neutral glyph stands in.
    icon: { glyph: Clapperboard },
    description: "higgsfield.description",
    notice: "higgsfield.notice",
    keywords: "higgsfield ai image video generate generation picture clip film soul kling seedance",
  },
  {
    id: "kling-ai",
    label: "Kling AI (Global)",
    url: "https://kling.ai/mcp/plugin",
    icon: { image: klingAiLogo },
    description: "klingAi.description",
    notice: "klingAi.notice",
    keywords: "kling klingai kling-ai kling 4.5 preview ai image video audio generate generation picture clip film omni motion control",
  },
  {
    id: "kling-ai-cn",
    label: "Kling AI (China)",
    url: "https://klingai.com/mcp/plugin",
    icon: { image: klingAiLogo },
    description: "klingAiCn.description",
    notice: "klingAiCn.notice",
    keywords: "kling klingai kling-ai-cn china kling 4.5 preview 可灵 4.5 preview ai image video audio generate generation picture clip film omni motion control",
  },
  {
    id: "composio-connect",
    label: "Composio Connect",
    url: "https://connect.composio.dev/mcp",
    // Composio publishes no logo licence we have checked, so a neutral glyph stands in.
    icon: { glyph: Blocks },
    description: "composioConnect.description",
    notice: "composioConnect.notice",
    keywords: "composio connect apps mcp oauth google sheets gmail slack github notion trello asana hubspot salesforce",
  },
  // AdPlug's single-service endpoints.
  {
    id: "adplug-google-ads",
    label: "AdPlug Google Ads",
    url: "https://api.adplug.app/mcp/google-ads",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplugGoogleAds.description",
    notice: "adplugGoogleAds.notice",
    keywords: "google ads adwords ppc paid search search ads sem performance max pmax shopping ads demand gen display youtube campaigns ad groups keywords search terms negative keywords budgets bidding bids conversions keyword planner keyword research forecast recommendations mcc manager account ad spend roas cpa cpc",
  },
  {
    id: "adplug-linkedin-ads",
    label: "AdPlug LinkedIn Ads",
    url: "https://api.adplug.app/mcp/linkedin-ads",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplugLinkedinAds.description",
    notice: "adplugLinkedinAds.notice",
    keywords: "linkedin ads linkedin campaign manager b2b ppc paid social sponsored content message ads conversation ads lead gen forms leads campaign groups campaigns ad sets audiences matched audiences targeting retargeting conversions insight tag demographics reach ad library competitor ads",
  },
  {
    id: "adplug-merchant-center",
    label: "AdPlug Merchant Center",
    url: "https://api.adplug.app/mcp/google-merchant-center",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplugMerchantCenter.description",
    notice: "adplugMerchantCenter.notice",
    keywords: "google merchant center gmc shopping feed product feed products feed audit disapproved products disapprovals item issues gtin free listings google shopping ecommerce price competitiveness best sellers performance max catalog catalogue",
  },
  {
    id: "adplug-search-console",
    label: "AdPlug Search Console",
    url: "https://api.adplug.app/mcp/google-search-console",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplugSearchConsole.description",
    notice: "adplugSearchConsole.notice",
    keywords: "google search console gsc seo organic search rankings average position clicks impressions ctr queries keywords pages indexing index coverage url inspection sitemaps core web vitals webmaster tools",
  },
  {
    id: "adplug-google-analytics",
    label: "AdPlug Google Analytics",
    url: "https://api.adplug.app/mcp/google-analytics",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplugGoogleAnalytics.description",
    notice: "adplugGoogleAnalytics.notice",
    keywords: "google analytics ga4 web analytics traffic sessions users engagement landing pages channels sources utm campaigns key events conversions ecommerce revenue funnels realtime ai referrals chatgpt tracking audit",
  },
  {
    id: "adplug-hubspot",
    label: "AdPlug HubSpot",
    url: "https://api.adplug.app/mcp/hubspot",
    icon: { image: adplugLogo },
    category: "marketing",
    signUp: ADPLUG_SIGN_UP,
    description: "adplugHubspot.description",
    notice: "adplugHubspot.notice",
    keywords: "hubspot crm contacts companies deals pipelines lifecycle stages lists segments workflows marketing emails reports leads sales revenue portals agency clients",
  },
  {
    id: "notion",
    label: "Notion",
    url: "https://mcp.notion.com/mcp",
    icon: { glyph: NotebookText },
    description: "notion.description",
    notice: "notion.notice",
    keywords: "notion pages databases docs documents wiki notes comments knowledge base productivity mcp",
  },
  {
    id: "lovable",
    label: "Lovable",
    url: "https://mcp.lovable.dev",
    icon: { glyph: WandSparkles },
    description: "lovable.description",
    notice: "lovable.notice",
    keywords: "lovable ai app builder apps websites full-stack fullstack code build publish deploy projects prototypes mcp",
  },
  {
    id: "zernio",
    label: "Zernio",
    url: "https://mcp.zernio.com/v2/mcp",
    icon: { glyph: Share2 },
    category: "social",
    description: "zernio.description",
    notice: "zernio.notice",
    keywords: "zernio social media posts scheduling publish dm dms inbox comments ads campaigns analytics whatsapp instagram linkedin x twitter facebook tiktok threads bluesky youtube pinterest mcp",
  },
] as const satisfies readonly HostedMcpApp[];

/** A row of the table, with its own literal id. */
export type HostedApp = (typeof HOSTED_MCP_APPS)[number];
export type HostedMcpAppId = HostedApp["id"];

/** The partners whose cards the Apps page's Suggested section offers, in table order. */
export const PARTNER_APPS: readonly HostedApp[] = HOSTED_MCP_APPS.filter((app) => "partner" in app);

export type HostedConnections = Readonly<Record<HostedMcpAppId, boolean>>;

interface ServerAddress { type?: string; url?: string }

/** The hosted app this server is, by exact address: type "http", https, the app's origin, its path with or without a
 * trailing slash, no query, hash or userinfo. A look-alike host or a URL carrying a key is never branded. */
export function hostedMcpApp(server: ServerAddress): HostedApp | undefined {
  if (server.type !== "http" || !server.url) return undefined;
  let address: URL;
  try { address = new URL(server.url); } catch { return undefined; }
  if (address.search || address.hash || address.username || address.password) return undefined;
  return HOSTED_MCP_APPS.find((app) => {
    const own = new URL(app.url);
    return address.origin === own.origin && (address.pathname === own.pathname || address.pathname === `${own.pathname}/`);
  });
}

/** `whop`, then `whop-2`, `whop-3`…: never an existing server's name. */
export function hostedServerName(app: HostedMcpApp, servers: ReadonlyArray<{ name: string }>): string {
  const names = new Set(servers.map((server) => server.name));
  let name: string = app.id;
  for (let suffix = 2; names.has(name); suffix++) name = `${app.id}-${suffix}`;
  return name;
}

export const HOSTED_KEY_HEADER = "Authorization";

type HostedEntry = ServerAddress & { name?: string; enabled: boolean; auth?: "signed-in" | "needs-sign-in"; headerKeys?: readonly string[] };

function holdsHostedHeader(server: HostedEntry): boolean {
  return server.headerKeys?.some(name => name.toLowerCase() === HOSTED_KEY_HEADER.toLowerCase()) === true;
}

function activeEntry(app: HostedApp, server: HostedEntry): boolean {
  if (!server.enabled) return false;
  if ("key" in app) return holdsHostedHeader(server);
  return server.auth === "signed-in" || (server.auth !== "needs-sign-in" && holdsHostedHeader(server));
}

export function hostedEntry<T extends HostedEntry>(app: HostedApp, servers: readonly T[], signingIn?: string | null): T | undefined {
  const matches = servers.filter(server => hostedMcpApp(server) === app);
  const pending = signingIn ? matches.find(server => server.name === signingIn) : undefined;
  return pending ?? matches.find(server => activeEntry(app, server)) ?? matches[0];
}

/** Every server of this app that counts as connected: a card's Disconnect has to clear all of them, not only the first. */
export function hostedActiveEntries<T extends HostedEntry>(app: HostedApp, servers: readonly T[]): T[] {
  return servers.filter(server => hostedMcpApp(server) === app && activeEntry(app, server));
}

/** The one rule for "connected", shared by the cards, the Connected filter and the count: the server is on and signed
 * in, or on and holding a saved Authorization header while no sign-in is pending; for a key app, on and holding its
 * key. */
export function hostedConnections(
  servers: readonly HostedEntry[],
): HostedConnections {
  return Object.fromEntries(HOSTED_MCP_APPS.map((app) => [
    app.id,
    servers.some((server) => hostedMcpApp(server) === app && activeEntry(app, server)),
  ])) as HostedConnections;
}

/** A server of the person's own: a hosted app's, Postiz's and the Google services show as their own cards instead. */
export function ownMcpServer(server: ServerAddress & { name: string }): boolean {
  return server.url === undefined || !(hostedMcpApp(server) || server.name === POSTIZ_SERVER || googleService(server.name, server.url));
}

/** The one rule for "connected" for such a server: on, and signed in if it takes a sign-in. */
export function mcpServerConnected(server: { enabled: boolean; auth?: "signed-in" | "needs-sign-in" }): boolean {
  return server.enabled && server.auth !== "needs-sign-in";
}
