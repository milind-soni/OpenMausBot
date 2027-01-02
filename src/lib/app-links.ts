export const APP_NAME = "OpenMausBot";
export const APP_REPOSITORY = "https://github.com/milind-soni/OpenMausBot";
export const DOCS_URL = `${APP_REPOSITORY}/tree/main/docs`;
export const HELP_CENTER_URL = DOCS_URL;
export const APPROVAL_LEVELS_URL = `${APP_REPOSITORY}/blob/main/docs/approval-levels.md`;
export const PASSKEY_HELP_URL = "https://docs.openmausbot.com/docs/troubleshooting/google-sign-in-cloud-browser";
export const NOTES_CHANGED_HELP_URL = "https://docs.openmausbot.com/docs/troubleshooting/notes-changed-card";
/** What "Share usage data" and "Daily check-in" send, and every host the app contacts. */
export const PRIVACY_DOCS_URL = "https://docs.openmausbot.com/docs/security/analytics";
export const FEEDBACK_URL = "https://discord.gg/9Wb8MEpXRs";
export const RELEASES_URL = `${APP_REPOSITORY}/releases`;
export const PRICING_URL = "https://www.openmausbot.com/pricing";
/** The website's Team plans: `#teams` opens the pricing page on its Team tab. */
export const TEAM_PLANS_URL = `${PRICING_URL}#teams`;
export const CLOUD_PLAN_URL = "https://cloud.openmausbot.com/cloud";
/** The same page with its Upgrade sheet open: the price first, and nothing changes until the person confirms it there. */
export const CLOUD_UPGRADE_URL = `${CLOUD_PLAN_URL}?upgrade=1`;
export const SDK_PLAN_URL = "https://mausbot.com/enterprise";
/** The Admin's team People page (openmaus-cloud docs/team-seats.md): people, seats and roles are managed there, never in
 * the app. `invite` opens its invite box (Owner and Admins); `seats` its seat stepper (the Owner, whose card pays). */
export const TEAM_PEOPLE_PAGES = { invite: "people?do=invite", seats: "people?do=seats" } as const;
/** `cloudPage`: the Admin's Cloud pages for this team's Cloud (`<admin origin>/cloud`), sent by the server. */
export function teamPeoplePage(team: { id: string; cloudPage?: string } | null | undefined, open: keyof typeof TEAM_PEOPLE_PAGES = "invite"): string | null {
  const base = serverBase(team?.cloudPage);
  return team && base ? `${base}/team/${encodeURIComponent(team.id)}/${TEAM_PEOPLE_PAGES[open]}` : null;
}
/** The team's admin pages on MausBot Cloud: people, apps, usage, rules and settings. */
export function teamAdminPage(team: { id: string; cloudPage?: string } | null | undefined): string | null {
  const base = serverBase(team?.cloudPage);
  return team && base ? `${base}/team/${encodeURIComponent(team.id)}` : null;
}
/** A server-supplied base address, kept as the server wrote it but only when it is a web address. */
function serverBase(value: string | undefined): string | null {
  return value && safeHttpUrl(value) ? value.replace(/\/+$/, "") : null;
}
export function withSource(url: string, source: string): string {
  const target = new URL(url);
  target.searchParams.set("src", source);
  return target.href;
}
export const LICENSE_URL = `${APP_REPOSITORY}/blob/main/LICENSE`;

export function appVersion(): string {
  return typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
}

export function desktopAppVersion(): string {
  return (typeof window !== "undefined" && window.ogb?.app?.version) || appVersion();
}

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
};

export function platformLabel(platform?: string): string | null {
  return (platform && PLATFORM_NAMES[platform]) ?? null;
}

/** A server-supplied link the page may follow: web addresses only, so a `javascript:` or `data:` value cannot run here. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export async function openExternalLink(url: string): Promise<void> {
  if (window.ogb?.openExternal) {
    await window.ogb.openExternal(ownerPageId(url) ? await ownerPageOnce(url) : url);
    return;
  }
  // In a browser nothing checks this for us, so the desktop's rule (electron/app-permissions.mjs externalLinkUrl) applies
  // here too: a web address, an email draft or an Obsidian note, never `javascript:` or `data:`.
  const safe = browserLink(url);
  if (safe) window.open(safe, "_blank", "noopener,noreferrer");
}

const OBSIDIAN_NOTE_FIELDS = new Set(["vault", "file"]);

/** The desktop app's Obsidian rule (electron/app-permissions.mjs `obsidianNoteUrl`), for a browser page: only `open` with
 * a vault and a file inside it. Obsidian's other actions (new, search, Advanced URI's commandid) can write notes or run
 * commands; an absolute `path` or a `..` escapes the vault. */
function obsidianNoteLink(rawUrl: string): string | null {
  if (/\p{Cc}/u.test(rawUrl)) return null;
  let url: URL;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== "obsidian:" || url.host !== "open" || url.pathname !== "" || url.username || url.password || url.port || url.hash) return null;
  if (url.search.includes("+")) return null;
  const fields = new Map<string, string>();
  const query = url.search.slice(1);
  for (const pair of query ? query.split("&") : []) {
    const parts = pair.split("=");
    let name: string, value: string;
    try { [name, value] = parts.map(decodeURIComponent); } catch { return null; }
    if (parts.length !== 2 || !OBSIDIAN_NOTE_FIELDS.has(name!) || fields.has(name!)) return null;
    if (!value!.trim() || /\p{Cc}/u.test(value!)) return null;
    fields.set(name!, value!);
  }
  if (!fields.has("vault")) return null;
  const file = fields.get("file");
  if (file !== undefined && (/^(?:[\\/~]|[a-zA-Z]:)/.test(file) || file.split(/[\\/]/).includes(".."))) return null;
  return url.toString();
}

/** A link this page may open: a web address (a path resolves against the page, as `window.open` would), or `mailto:` and
 * an Obsidian note link as the desktop app allows. */
function browserLink(url: string): string | null {
  if (/^\s*mailto:/i.test(url)) return url.trim();
  if (/^\s*obsidian:/i.test(url)) return obsidianNoteLink(url.trim());
  try {
    return safeHttpUrl(new URL(url, window.location?.href).href);
  } catch {
    return null;
  }
}

/** An owner-only page's link, `/api/published-pages/<id>/`, opens only where the owner is signed in, and the system browser
 * the desktop app hands links to is not. It gets the same link with a one-time code instead, which lets that browser in
 * for this page alone; anything else, or a server that refuses, keeps the link as it was. */
export function ownerPageId(url: string): string | undefined {
  let link: URL;
  try { link = new URL(url); } catch { return undefined; }
  return link.search || link.hash ? undefined : /^\/api\/published-pages\/([a-z0-9]{20,63})\/$/.exec(link.pathname)?.[1];
}

/** The same one-time link for the app's own preview frame, on the app's own address: the page's cookie is SameSite=Lax,
 * so a frame inside the app keeps it only when the page loads from the app's own site. Null when the server refuses. */
export async function ownerPageFrameUrl(url: string): Promise<string | null> {
  const pageId = ownerPageId(url);
  if (!pageId) return null;
  try {
    // Over MausBot Relay the app's own address is not the server, so a frame there could not reach the page.
    if ((await import("./relay-server")).relayLink()) return null;
    const { api } = await import("@/state/api");
    const once = new URL((await api<{ url: string }>(`/api/published-pages/${pageId}/open`, { method: "POST", body: "{}" })).url, window.location.origin);
    return once.pathname === new URL(url).pathname ? new URL(`${once.pathname}${once.search}`, window.location.origin).href : null;
  } catch {
    return null;
  }
}

async function ownerPageOnce(url: string): Promise<string> {
  const link = new URL(url);
  const pageId = ownerPageId(url);
  try {
    const { api } = await import("@/state/api");
    const once = new URL((await api<{ url: string }>(`/api/published-pages/${pageId}/open`, { method: "POST", body: "{}" })).url);
    return once.origin === link.origin && once.pathname === link.pathname ? once.href : url;
  } catch {
    return url;
  }
}
