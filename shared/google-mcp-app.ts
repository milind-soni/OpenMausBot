// OpenMausBot's own Google app, used when the person has not set up one of their own. Both are empty until the app's
// Google Cloud project exists: with them empty, the Google card asks the person for their own app instead.
// The app is a Google "Desktop app" OAuth client. Google treats a desktop client's secret as not confidential (it ships
// inside every copy of the app, and PKCE protects each sign-in), which is why it may sit here in the source.
// The server alone reads this file: the renderer never imports it.
import type { GoogleServiceId } from "./google-mcp.ts";

export const GOOGLE_APP_CLIENT_ID = "";
export const GOOGLE_APP_CLIENT_SECRET = "";

const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
const FILES = scope("drive.file");

/** What the built-in app may ask Google for, per service: only scopes Google has approved for it. Google reviews each
 * scope on its own, and a restricted one (all of Gmail's, Drive beyond drive.file, Chat's message history) needs a yearly
 * outside audit, so the built-in app asks for none of those. A service left out is offered only with the person's own
 * Google app, which always asks for the service's full list (shared/google-mcp.ts). A service runs with part of its
 * list: each tool call needs only its own scopes, and one that lacks them is refused on its own. */
export const GOOGLE_APP_SCOPES: Readonly<Partial<Record<GoogleServiceId, readonly string[]>>> = {
  calendar: [scope("calendar.calendarlist.readonly"), scope("calendar.events.freebusy"), scope("calendar.events.readonly"), scope("calendar.events")],
  tasks: [scope("tasks.readonly"), scope("tasks")],
  contacts: [scope("directory.readonly"), scope("userinfo.profile"), scope("contacts.readonly")],
  drive: [FILES],
  docs: [FILES, scope("documents.readonly"), scope("documents")],
  sheets: [FILES, scope("spreadsheets.readonly"), scope("spreadsheets")],
  slides: [FILES, scope("presentations.readonly"), scope("presentations")],
  chat: [scope("chat.spaces.readonly"), scope("chat.memberships.readonly"), scope("chat.messages.create"), scope("chat.users.readstate"), scope("chat.users.spacesettings")],
};
