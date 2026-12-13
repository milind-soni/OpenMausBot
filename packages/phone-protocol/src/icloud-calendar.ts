// The iCloud Calendar connector's fixed names, shared by the server (tools, per-bot checks) and the app (bot settings, the
// card). Tool names are upper-snake with the ICLOUDCALENDAR_ prefix so the connector grant and scope rules apply unchanged.

/** The connector slug in a bot's connectorScopes.apps and connectorTools. */
export const ICLOUD_CALENDAR_SLUG = "icloudcalendar";
/** The MCP server name bots see (tools arrive as mcp__icloudcalendar__ICLOUDCALENDAR_<ACTION>). */
export const ICLOUD_CALENDAR_MCP_SERVER = "icloudcalendar";
/** What a bot passes as request_credential's credential_id for the iCloud Calendar card. */
export const ICLOUD_CALENDAR_CREDENTIAL = "icloudCalendar";
/** Where the person makes the app-specific password the card asks for. */
export const ICLOUD_APP_PASSWORD_URL = "https://account.apple.com/account/manage";

export const ICLOUD_CALENDAR_READ_TOOL_NAMES = ["ICLOUDCALENDAR_LIST_CALENDARS", "ICLOUDCALENDAR_LIST_EVENTS"] as const;
export const ICLOUD_CALENDAR_TOOL_NAMES = [...ICLOUD_CALENDAR_READ_TOOL_NAMES] as const;
export type ICloudCalendarToolName = (typeof ICLOUD_CALENDAR_TOOL_NAMES)[number];

export interface ICloudCalendarConnectRequest {
  appleId: string;
  /** An app-specific password from the Apple account page, never the Apple ID's own password. */
  password: string;
}

export interface ICloudCalendarAccountView {
  appleId: string;
  connectedAt: string;
  /** Why it needs the person, in one plain sentence. */
  problem?: string;
}

/** GET /api/icloud-calendar. */
export interface ICloudCalendarStatus {
  state: "unavailable" | "signed-out" | "connected";
  account?: ICloudCalendarAccountView;
  /** Why it is unavailable here. */
  reason?: string;
}

/** What POST /api/icloud-calendar answers: it signed in and listed the calendars, or why not. */
export type ICloudCalendarConnectAnswer = { ok: true; account: ICloudCalendarAccountView; calendars: string[] } | { ok: false; error: string };
