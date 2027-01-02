# Terminal setup

Install [Node.js](https://nodejs.org/) 24 or newer, then choose either way to run OpenMausBot:

```sh
# Install once, then use the short command:
npm install -g openmausbot
openmausbot
```

Or, without a global install:

```sh
npx openmausbot
```

Use the same command next time. The first launch guides you through setup; later launches reuse your saved AI connection and phone-access choice. `openmausbot start` is the same as the bare command. If that workspace is already running, OpenMausBot opens it instead of starting a second server.

## First launch

Use ↑/↓ and Enter to choose. Plain terminals show numbered choices instead.

1. Choose ChatGPT/Codex, Claude Code, another listed AI, or an API service. With no account and no key, choose **OpenCode**: free models, no account needed. Existing supported connections are also listed.
2. Sign in with the provider, or paste an API key into the hidden prompt. Setup asks before installing a missing Codex or Claude CLI. OpenCode has no sign-in: setup asks before downloading it (about 120 MB, into the data directory) and then reads its current model list. Codex also offers device-code sign-in for a remote terminal. API choices include OpenAI, OpenRouter, Groq, and other OpenAI-compatible endpoints. If the provider's answer can mean a wrong key, setup asks for the key again; if the key is right, press Enter to move on.
3. Choose a model and save. An API connection asks permission to send a short test message, which the provider may charge for. Native CLI setup confirms sign-in; it does not test the chosen model with a message. Model access is checked when you send one.
4. Optionally connect a phone, or choose **Skip for now**. Your AI setup is already saved before this step.

The workspace then starts, opens its local address in a browser on this computer, and says how to get in:

```text
 ▐••▌ MausBot is running  0.1.217

      Open   http://127.0.0.1:8799/pair#code=FQ2S-9YP8-E72W
      Code   FQ2S-9YP8-E72W   if your browser asks; works once, until 16:53
      Log    ~/.openmausbot/logs/server-1798197217840-77247.log

      openmausbot chat    talk to your bots in a terminal
      openmausbot pair    a code for another browser
      openmausbot setup   change your AI or add a phone; stop MausBot first

      Keep this window open. Ctrl+C stops MausBot; your work stays saved.
```

The code signs one browser in with full access. Every start makes a new one, and `openmausbot pair` makes another. On SSH or a computer without a graphical desktop, open the printed address using an appropriate connection instead. Automatic browser opening only uses the local address, without the code, so a new browser asks for it once; `--no-open` disables it.

Keep the terminal open while using your bots. This runs a foreground server, not an installed background service. Ctrl-C or closing the terminal window stops the server without deleting saved work; closing the browser alone does not stop it. Bots keep working only while the computer and server are running.

Codex and Claude Code support agent tools. API-key connections currently support chat only. A ChatGPT or Claude subscription does not include separately billed API usage. Changing the saved default affects **new bots only**; existing bots and conversations keep their settings.

## Optional phone access

A phone cannot connect to this computer's `localhost` address. The harness also does not listen on your LAN address. The guide does not create a phone QR until a configured HTTPS address has been checked against this workspace.

Choose one connection method:

- **Managed HTTPS address:** setup asks explicit permission for a public endpoint through Cloudflare and a possible connector download. Device pairing protects chat and settings; the pairing page and basic server identity remain publicly reachable. Sign in to an **OpenMausBot account** using an emailed code, or reuse this machine's saved account. This account is separate from ChatGPT, Claude, or an API-provider account. The connection stays active while OpenMausBot runs.
- **Existing Tailscale:** both computer and phone must already be signed in to the same tailnet, with HTTPS certificates enabled. Setup asks before enabling HTTPS serving to that tailnet; it does not install or sign in to Tailscale for you.
- **Existing HTTPS address (advanced):** supply the origin of a reverse proxy you already configured, such as `https://maus.example.com`. Do not paste a password, path, query, or pairing code. Entering an address does not create the proxy or open a LAN listener.

After the connection is ready:

- **iPhone/iPad:** scan the QR with Camera to open Safari, or inside the OpenMausBot iOS app if you have it.
- **Android:** the QR is an app link, so scan it inside the OpenMausBot app.
- **Without scanning:** open the web address printed below the QR on the phone and type the code.

Choose **Connect** on the phone. Scanning alone is not a successful pairing. The code is private, single-use, and works for 10 minutes. Guided phone pairing grants client access for chat and approvals, not settings or pairing administration.

If the workspace starts but its HTTPS check fails, the local workspace remains usable and no phone code is created. Fix the connection and run the printed `openmausbot pair --phone` command in another terminal to try again. A missing account, connector, or Tailscale prerequisite can prevent startup; follow the printed error, or use `openmausbot --local`. To add phone access after skipping it, stop the server, run `openmausbot setup`, then start it again.

## Commands

The examples below assume a global install; prefix them with `npx` otherwise.

| Command | Use |
| --- | --- |
| `openmausbot` | Set up once, then start with saved settings. |
| `openmausbot setup` | Revisit AI and optional phone setup, save, and exit without starting. This is not a reset. |
| `openmausbot --no-open` | Start without opening a browser. |
| `openmausbot --local` | Ignore saved remote access for this launch; keep the saved choice for next time. |
| `openmausbot --no-pair` | Suppress phone setup prompts and pairing invitations. This does **not** turn off saved remote access; use `--local` for that. |
| `openmausbot pair` | Make a code for another browser while the workspace is running, or with `--phone` one for a phone while its HTTPS connection answers. |
| `openmausbot devices` | List paired devices; `openmausbot devices revoke ID` signs one out. |
| `openmausbot serve` | Start without onboarding prompts or automatic browser opening; specify remote-access flags explicitly for a service. |
| `openmausbot account login` | Sign in to an OpenMausBot account for `--tunnel`; this does not sign in to an AI provider or start the tunnel. |
| `openmausbot help` | The commands on one screen; `openmausbot help COMMAND` explains one. |
| `openmausbot completion` | How to finish commands and names with Tab in your shell. |

Once it runs, give bots work from another terminal with `openmausbot run`, and see them all with `openmausbot status --watch`: [the command line](headless-cli.md).

When another program uses port 8799, a start from a terminal takes 18799 or 28799 instead and says so. A port you name with `--port` or `OMB_PORT` is never swapped for another, and neither is a service's.

`start` accepts the same server options as `serve`, including `--port`, `--data-dir`, `--tailscale`, `--tunnel`, and `--public-url`. Keep using your custom data directory and port when starting or pairing:

```sh
openmausbot setup --data-dir /path/to/omb-data --port 8799
openmausbot --data-dir /path/to/omb-data --port 8799
```

Setup needs an interactive terminal. Later starts can run without one once setup is complete. Stop a running server before changing its setup or access mode; `openmausbot setup` changes nothing while it runs. `--local` does not turn off a remote connection belonging to a server that is already running. You do not need to delete configuration, bots, or conversations to reconfigure it.

## Credentials and cancellation

API keys are hidden while typed or pasted. New API connections save their key in the data directory's `config.json` as **plaintext, not encrypted**, with owner-only permissions (`0600`) on Unix. Managed-access account credentials in `tunnel-account.json` are also plaintext with `0600` permissions on Unix. Keep these files and backups private. Native provider sign-in credentials are managed by the provider's own CLI.

The packaged desktop app does not keep your AI provider and service keys there: it encrypts them with the operating system (Keychain on macOS, DPAPI on Windows, the system secret store on Linux, where a desktop without one gets only Electron's fixed-key obfuscation) in `credentials.bin` and moves keys it finds in `config.json` into that store at startup. Keys entered through this CLI setup, OpenCode provider keys, keys given to one engine (`environment` or `key`), and MCP header values stay plaintext in `config.json`, on desktop too. `mcp-oauth.json` is also plaintext.

Ctrl-C during AI setup leaves unsaved OMB changes unapplied. Installations and provider sign-ins already completed remain available. Ctrl-C during the later phone step keeps the AI setup you already saved, exits without starting a server, and does not undo an account sign-in already completed. Run `openmausbot setup` to continue; no destructive reset is needed.

For remote access and background deployment options, see [self-hosting](self-hosting.md) and [the VPS guide](deploy-vps.md).
