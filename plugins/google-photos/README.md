# Google Photos photo frame

Enable the Google Photos Library API and Google Photos Picker API in a Google Cloud project. Create a Web application OAuth client and register the exact redirect URL with Google. Configure these variables on the HausMaus server:

| Variable | Value |
| --- | --- |
| `OMB_GOOGLE_PHOTOS_CLIENT_ID` | The Web application client ID |
| `OMB_GOOGLE_PHOTOS_CLIENT_SECRET` | The matching client secret |
| `OMB_GOOGLE_PHOTOS_REDIRECT_URI` | The server's HTTPS URL ending in `/api/dashboard/google-photos/callback` (HTTP is also supported for localhost) |

For local development at `http://localhost:5199`, register
`http://localhost:5199/api/dashboard/google-photos/callback`. Use the exact origin that opens your dashboard. The dev UI forwards the callback to the API server. Add the three settings to the gitignored `.env.local`, then start the API server with that file:

```sh
pnpm dev:server
```

For a deployed server, set the three environment variables in its hosting configuration and restart it. Then open **Configure dashboard → Google Photos → Connect Google Photos** to grant access and set up the album. Connected Apps authorizes Composio separately. The dashboard connection uses the configured OAuth client for Picker, album creation, and playback. If your Google project is in Testing, add the account as a test user and expect periodic reconnection. Keep the client secret on the server. See [Google's OAuth setup guide](https://developers.google.com/photos/overview/configure-your-app).

To use a standalone photo frame, choose **Google Photos** in a bot's **UI Interface**, open the bot's UI view, and configure its frame. Each bot has its own connection and album selection. The dashboard and standalone frame use the same settings for a given bot.

`pnpm build:photo-plugin` builds the sandboxed configurator when running from source. Server builds bundle it automatically. Use synthetic photos and an isolated account for live Google verification. The plugin has no Google Photos delete or remove action.
