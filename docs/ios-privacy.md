# OpenMausMobile privacy

OpenMausMobile is a companion for an OpenMausBot service chosen and operated
by the user. Local Wi-Fi and Tailscale connections work without an OpenMausBot
account. A user may separately sign in on the desktop to enable the optional
**Use your phone anywhere** HTTPS connection.

## Data handling

- The iOS app stores the selected computer address in iOS preferences and its
  pairing token in the iOS Keychain.
- The iOS Share extension can access that selected computer metadata through a
  private App Group and its pairing token through a shared Keychain access
  group. No other app receives those values.
- The computer remains the source of bots, transcripts, approvals, credentials,
  SQLite data, and screen images. OpenMausBot's hosted control plane does not
  store a copy of that content.
- When a user completes a supported credential request on the phone, the value
  exists only in the native secure field long enough to encrypt it with the
  public key pinned by that computer's QR code. The app clears that field
  immediately after encryption. It may keep the resulting ciphertext in memory
  long enough to retry the exact same operation after an interrupted response;
  that ciphertext is never persisted and is discarded when the app exits.
  Submission is available only
  through hosted HTTPS or Tailscale, not cleartext LAN or Bonjour HTTP. The
  sidecar and optional hosted relay receive an HPKE ciphertext, not the value.
  Only the paired packaged
  desktop processes receive the private key: the embedded server decrypts and
  passes the value over Electron's private process channel to commit through
  the same operating-system-encrypted store used by Settings. The value is not
  written to
  iOS preferences or Keychain by OpenMausMobile, chat, SQLite, logs, or the
  hosted control-plane database. The user's chosen Password AutoFill provider
  may separately store it under that provider's own settings and privacy terms.
- On a local Wi-Fi or Tailscale connection, phone traffic goes directly to the
  user's computer. Tailscale is a separate service with its own privacy terms.
- If the desktop user enables optional hosted access, OpenMausBot stores the
  account email address, an internal account ID, and computer installation
  metadata: an opaque installation ID, opaque client ID, computer display name,
  operating system, app version, status, and security timestamps. It also stores
  opaque Cloudflare Tunnel/DNS resource IDs and redacted operational errors.
  These records are used only for sign-in, ownership, abuse prevention,
  provisioning, revocation, support, and reliability.
- The optional HTTPS route is proxied by Cloudflare to an outbound-only
  `cloudflared` connector on the user's computer. Messages, approvals,
  transcript responses, and screen frames pass through Cloudflare in transit,
  but are not written to the OpenMausBot control-plane database. Cloudflare may
  process IP addresses and connection/request metadata as OpenMausBot's service
  provider under Cloudflare's privacy terms.
- Connector tokens stay in the desktop operating system's encrypted credential
  store. Pairing tokens and the phone's device credential are not stored in
  the hosted control-plane database.
- Closed-app alerts: when the phone allows notifications, the app gives its
  paired computer the Apple Push Notification service device token for this
  app install. A computer with optional hosted access, or a MausBot Cloud
  through its Admin, registers that token (phone push is on by default, and
  nothing is registered until a paired phone gives its token)
  with the OpenMausBot control plane, which stores it with the installation
  ID, the APNs environment and timestamps so it can ask Apple to deliver an
  alert. An alert carries only its kind, the bot's and room's names,
  opaque IDs, for a finished routine run, the short line the user may have
  written for that routine's alert, and for something a bot watches in a
  connected app, while the phone's switch for these alerts is on, the title of
  the bot's message (such as the sender and subject of an email, or a few words
  the bot quotes from it); never the rest of the text, replies, file paths or
  secrets. Apple
  processes the token and alert under its own terms. The token is deleted
  when the phone is unpaired or removes the computer, when Apple reports it
  invalid, and when the computer's hosted access is revoked.
- Live Activities of a closed app: the app also gives its computer the Live
  Activity tokens of this app install, registered, stored and deleted like the
  alert token. A pushed activity carries a bot's name and look, whether it is
  working or needs the user, what kind of answer it waits for, how many bots
  wait, and opaque IDs. When the bot waits on a card with short choices, it
  also carries up to three of those choices as the card words them, each at
  most 60 characters, so the user can answer from the activity; never the
  question or any other message text.
- When a user explicitly chooses OpenMausBot from another app's Share sheet, or
  uses the attachment button in a chat, the selected text, link, image, or
  supported document is sent to the bot or room the user confirms. Images and
  documents are stored in the attachments directory on the user's computer with
  generated names and owner-only file permissions. Individual images are
  limited to 10 MiB, documents to 25 MiB, and one message to four items and
  50 MiB total. Attachment storage defaults to 4 GiB on a local or self-hosted
  computer and 8 GiB on personal and team Cloud services. A server operator can
  override either default by setting `OMB_ATTACHMENTS_MAX_BYTES` to a positive
  whole number of bytes. The service refuses uploads that would exceed the
  limit and keeps files referenced by older conversations. The storage total
  shown in Settings includes retained originals. The upload check excludes
  those originals, so uploads can still succeed when the total exceeds the limit.
  Voice notes an agent sends are mp3 files in that same attachments directory
  with generated names and the same owner-only permissions, and they count
  against the same storage limit.
  In-chat selections remain in memory until the message succeeds or the draft
  is discarded. Temporary Share-extension copies are removed after a completed
  send or cancellation. If iOS terminates the extension mid-transfer, the next
  Share sheet session removes the abandoned copy immediately; an OpenMausMobile
  foreground launch removes it once it is at least 60 minutes old.
- Opening a file link sent by a bot requests that exact file from the paired
  computer over the selected authenticated companion connection. The app keeps
  a temporary local preview only while it is open, then removes it. Ordinary
  web links continue to open in the system browser. The hosted control plane
  does not store either the source file or its preview.
- The app contains no advertising or analytics SDKs, does not track users
  across other companies' apps or websites, and does not sell personal data.

Local HTTP connections should only be used on a network the user trusts.
Tailscale and hosted HTTPS access are encrypted alternatives for untrusted or
remote networks; neither makes a sleeping or powered-off computer reachable.

## Retention, control, and deletion

Unpairing removes the computer address and pairing token from the phone.
Revoking the phone in OpenMausBot's Companion settings invalidates that device
credential. Transcript deletion is controlled by the OpenMausBot installation
that stores the transcript.

Signing out of optional hosted access stops advertising the hosted address,
revokes the computer installation credential, and schedules deletion of its
Cloudflare Tunnel and DNS record. Account email, account identifiers,
installation/security metadata, and operational records are retained while
needed to operate and protect the service, and otherwise until the account
holder asks for deletion. Some minimal records may be retained when required
for security, fraud prevention, dispute resolution, or law.

To request a copy or deletion of hosted account data, open an
[OpenMausBot Support](https://github.com/milind-soni/OpenMausBot/issues) request
without posting an OTP, pairing code, device token, connector token, or other
secret. The maintainer will provide a private way to verify control of the
email address. Deleting hosted account data does not delete transcripts stored
on the user's own computer.

## Support

Privacy questions can be opened at
[OpenMausBot Support](https://github.com/milind-soni/OpenMausBot/issues).
