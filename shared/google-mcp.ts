// Google's own hosted MCP servers, one per service. From 1 February 2027 Google lets an AI agent reach Gmail, Calendar
// and Drive only through these servers, so OpenMausBot writes no Google tools of its own: each service is an ordinary
// URL MCP server entry under a name kept for it, and one Google sign-in serves every service the person turned on.
// Endpoints and scopes as Google's "Configure the Google MCP servers" page lists them (checked 2026-12-12).

export type GoogleServiceId = "gmail" | "calendar" | "drive" | "docs" | "sheets" | "slides" | "tasks" | "chat" | "contacts";

export interface GoogleService {
  readonly id: GoogleServiceId;
  /** The MCP server name bots see its tools under (`mcp__google-gmail__…` on Claude Code). Kept for this service. */
  readonly name: `google-${GoogleServiceId}`;
  /** Google's own name for it, never translated. */
  readonly label: string;
  /** Its streamable HTTP endpoint. An entry is this service only at exactly this address. */
  readonly url: string;
  /** What its tools need: asked for in one consent screen with every other service turned on. */
  readonly scopes: readonly string[];
}

const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
/** Only read scopes from the service catalog. Calendar availability and the Contacts profile use different names. */
export function googleReadScopes(service: GoogleService): string[] {
  return service.scopes.filter((value) => value.endsWith(".readonly") || value === scope("calendar.events.freebusy") || value === scope("userinfo.profile"));
}

const DRIVE_FILES = [scope("drive.readonly"), scope("drive.file")];

export const GOOGLE_SERVICES: readonly GoogleService[] = [
  // Not gmail.settings.basic, which only create_filter needs: a service counts as signed in only with every scope on its
  // list, so adding one would show every Gmail already connected as needing a sign-in, with no reason the person can see.
  { id: "gmail", name: "google-gmail", label: "Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1",
    scopes: [scope("gmail.readonly"), scope("gmail.compose"), scope("gmail.modify")] },
  { id: "calendar", name: "google-calendar", label: "Calendar", url: "https://calendarmcp.googleapis.com/mcp/v1",
    scopes: [scope("calendar.calendarlist.readonly"), scope("calendar.events.freebusy"), scope("calendar.events.readonly"), scope("calendar.events")] },
  { id: "drive", name: "google-drive", label: "Drive", url: "https://drivemcp.googleapis.com/mcp/v1", scopes: DRIVE_FILES },
  { id: "docs", name: "google-docs", label: "Docs", url: "https://docsmcp.googleapis.com/mcp/v1",
    scopes: [...DRIVE_FILES, scope("documents.readonly"), scope("documents")] },
  { id: "sheets", name: "google-sheets", label: "Sheets", url: "https://sheetsmcp.googleapis.com/mcp/v1",
    scopes: [...DRIVE_FILES, scope("spreadsheets.readonly"), scope("spreadsheets")] },
  { id: "slides", name: "google-slides", label: "Slides", url: "https://slidesmcp.googleapis.com/mcp/v1",
    scopes: [...DRIVE_FILES, scope("presentations.readonly"), scope("presentations")] },
  { id: "tasks", name: "google-tasks", label: "Tasks", url: "https://tasksmcp.googleapis.com/mcp/v1",
    scopes: [scope("tasks.readonly"), scope("tasks")] },
  { id: "chat", name: "google-chat", label: "Chat", url: "https://chatmcp.googleapis.com/mcp/v1",
    scopes: [scope("chat.spaces.readonly"), scope("chat.memberships.readonly"), scope("chat.messages.readonly"), scope("chat.messages.create"),
      scope("chat.users.readstate"), scope("chat.users.spacesettings")] },
  { id: "contacts", name: "google-contacts", label: "Contacts", url: "https://people.googleapis.com/mcp/v1",
    scopes: [scope("directory.readonly"), scope("userinfo.profile"), scope("contacts.readonly")] },
];

/** Where the person's one Google sign-in is kept in the sign-in store. Not a valid server name, so no entry can take it. */
export const GOOGLE_ACCOUNT_KEY = "google:account";
/** The address that sign-in is bound to: it fixes the loopback port Google returns to, so the redirect address a person
 * registers on their own Google app never changes. */
export const GOOGLE_ACCOUNT_URL = "https://accounts.google.com/";

/** The setup page in our docs; it walks through the Google Cloud steps and links on to Google's own guide. */
export const GOOGLE_MCP_DOCS_URL = "https://docs.openmausbot.com/docs/connected-apps/google";

const BY_NAME: ReadonlyMap<string, GoogleService> = new Map(GOOGLE_SERVICES.map((service) => [service.name, service]));

/** The Google service an entry is: the name kept for it, at exactly its address. Any other entry under such a name was
 * set up before the name was kept, and is a server of the person's own. */
export function googleService(name: string, url: unknown): GoogleService | undefined {
  const service = BY_NAME.get(name);
  return service && service.url === url ? service : undefined;
}

/** Whether a server name is kept for a Google service: no new custom server may take one. */
export function isGoogleServiceName(name: string): boolean {
  return BY_NAME.has(name);
}

/** GET /api/mcp/google. Never a secret or a token. */
export interface GoogleConnectionStatus {
  /** `signed-in`: Google answered for every service that is on; `needs-sign-in`: one that is on still needs it. */
  account: "signed-in" | "needs-sign-in" | "none";
  /** Which Google app signs in: the person's own (its client ID shown), OpenMausBot's own, or none set up yet. */
  app: { source: "own"; clientId: string } | { source: "built-in" } | { source: "none" };
  /** One choice for every service on the person's own app. Absent on servers without this option. */
  readOnly?: boolean;
  /** Even a partial grant must be disconnected before changing the choice. */
  hasGrant?: true;
  /** The return address to register on a Google app of the "Web application" type. */
  redirectUri: string;
  services: Array<{
    id: GoogleServiceId;
    name: string;
    on: boolean;
    /** Signed in with every scope this service needs. */
    signedIn: boolean;
    /** A server of another kind already uses this name: this card leaves it alone. */
    taken?: true;
    /** The built-in Google app doesn't offer it: it needs the person's own app. */
    ownAppOnly?: true;
    /** The built-in Google app offers it in part (the relay says what): the card says what it can't do. */
    limited?: true;
  }>;
  /** The services MausBot's own Google app offers, when there is one. */
  builtInOffers?: GoogleServiceId[];
  /** The Google account signed in, when Google named it. */
  email?: string;
  /** Google refuses every call with this sign-in: its app was not made for an AI agent. */
  problem?: "agent-app";
  /** Signed out here, but Google could not be told to end the grant: the person removes it themselves. */
  revokeFailed?: true;
  /** On a personal Cloud, MausBot's own Google app isn't available right now (the relay said so): only the own app works. */
  builtInUnavailable?: true;
}

/** Why the Google card is not offered on a Team Cloud: each service would sign in as one person for every member. */
export const GOOGLE_NOT_ON_TEAM = "Google isn't on a Team Cloud yet: every bot there would use one person's Google account.";
