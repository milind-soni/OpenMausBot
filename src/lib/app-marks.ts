// Which mark an app's icon is drawn with: its vendored logo, else (only while usage data is on) its remote logo or its
// site's favicon, else its initial on a tile in its colour.
import { APP_LOGOS, type AppLogo } from "./app-logos";

/** The sites of the apps that have a mark or a colour here, by exact domain (and its subdomains), so a lookalike site
 * never wears another's mark. Kept here, not read from the sign-in sites table, which brings the public-suffix list into
 * the launch bundle. */
const SITES: Readonly<Record<string, string>> = {
  "gmail.com": "gmail", "mail.google.com": "gmail", "calendar.google.com": "googlecalendar", "sheets.google.com": "googlesheets",
  "docs.google.com": "googledocs", "drive.google.com": "googledrive", "slides.google.com": "googleslides", "meet.google.com": "googlemeet",
  "maps.google.com": "googlemaps", "youtube.com": "youtube", "github.com": "github", "gitlab.com": "gitlab", "bitbucket.org": "bitbucket",
  "notion.so": "notion", "notion.com": "notion", "linear.app": "linear", "sentry.io": "sentry", "posthog.com": "posthog", "discord.com": "discord",
  "x.com": "twitter", "twitter.com": "twitter", "reddit.com": "reddit", "hubspot.com": "hubspot", "atlassian.net": "jira", "atlassian.com": "jira",
  "asana.com": "asana", "trello.com": "trello", "dropbox.com": "dropbox", "airtable.com": "airtable", "figma.com": "figma", "stripe.com": "stripe",
  "zoom.us": "zoom", "shopify.com": "shopify", "clickup.com": "clickup", "intercom.com": "intercom", "zendesk.com": "zendesk", "webflow.com": "webflow",
  "vercel.com": "vercel", "supabase.com": "supabase", "miro.com": "miro", "todoist.com": "todoist", "box.com": "box", "whatsapp.com": "whatsapp",
  "telegram.org": "telegram", "cloudflare.com": "cloudflare", "netlify.com": "netlify", "spotify.com": "spotify", "perplexity.ai": "perplexityai",
  "slack.com": "slack", "salesforce.com": "salesforce", "outlook.com": "outlook", "teams.microsoft.com": "microsoftteams", "monday.com": "monday",
  "canva.com": "canva", "pipedrive.com": "pipedrive", "linkedin.com": "linkedin", "mailchimp.com": "mailchimp", "zapier.com": "zapier",
  "calendly.com": "calendly", "typeform.com": "typeform",
};

/** Brand colours of apps with no vendored mark, for their tiles. */
const TILE_COLOURS: Readonly<Record<string, string>> = {
  slack: "4A154B", salesforce: "00A1E0", outlook: "0078D4", microsoftteams: "6264A7", monday: "FF3D57", canva: "00C4CC",
  pipedrive: "017737", linkedin: "0A66C2", mailchimp: "FFE01B", zapier: "FF4F00", calendly: "006BFF", typeform: "262627",
};
/** A tile for an app nobody listed takes one of these, the same one for the same name every time. */
const FALLBACK_COLOURS = ["5E6AD2", "0B8A6F", "C2410C", "7C3AED", "0369A1", "BE185D", "4D7C0F", "B45309"];

export interface AppIconCard { slug?: string | null; domain?: string | null; label: string }

function hostOf(domain: string): string {
  return domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
}

export function appSlug(card: AppIconCard): string | null {
  const slug = card.slug?.trim().toLowerCase();
  if (slug) return slug;
  if (!card.domain) return null;
  const host = hostOf(card.domain);
  const labels = host.split(".");
  for (let at = 0; at < labels.length - 1; at++) {
    const site = labels.slice(at).join(".");
    if (Object.hasOwn(SITES, site)) return SITES[site]!;
  }
  return null;
}

export function bundledLogo(card: AppIconCard): AppLogo | null {
  const slug = appSlug(card);
  return slug && Object.hasOwn(APP_LOGOS, slug) ? APP_LOGOS[slug]! : null;
}

/** The tile's colour, as six hex digits. */
export function tileColour(card: AppIconCard): string {
  const slug = appSlug(card);
  if (slug && Object.hasOwn(APP_LOGOS, slug)) return APP_LOGOS[slug]!.hex;
  if (slug && Object.hasOwn(TILE_COLOURS, slug)) return TILE_COLOURS[slug]!;
  let hash = 0;
  for (const char of (slug ?? card.label).toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return FALLBACK_COLOURS[hash % FALLBACK_COLOURS.length]!;
}

function luminance(hex: string): number {
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** A near-black mark (GitHub, X, Notion) is drawn in the text colour, so it shows on a dark theme too. */
export const inkMark = (logo: AppLogo): boolean => luminance(logo.hex) < 0.12;
/** A light tile carries dark text. */
export const lightTile = (hex: string): boolean => luminance(hex) > 0.6;

export const faviconUrl = (domain: string): string => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostOf(domain))}&sz=64`;
