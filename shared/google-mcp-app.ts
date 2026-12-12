// OpenMausBot's own Google app, used when the person has not set up one of their own. Both are empty until the app's
// Google Cloud project exists: with them empty, the Google card asks the person for their own app instead.
// The app is a Google "Desktop app" OAuth client. Google treats a desktop client's secret as not confidential (it ships
// inside every copy of the app, and PKCE protects each sign-in), which is why it may sit here in the source.
// The server alone reads this file: the renderer never imports it.

export const GOOGLE_APP_CLIENT_ID = "";
export const GOOGLE_APP_CLIENT_SECRET = "";
