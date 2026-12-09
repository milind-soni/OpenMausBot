# Setting up a server over SSH

Two opt-in runs against a throwaway Ubuntu 24.04 machine with systemd and sshd
in Docker (`deploy/e2e/ssh-box.mjs`). They make their own key under a
throwaway HOME and reach the machine as the ssh Host `e2e-box`; the
container and the folders are removed afterwards. Both need Docker, and the
container needs the internet (nodejs.org, npmjs.com).

```sh
OMB_SSH_INSTALL_E2E=1 node deploy/e2e/ssh-install.mjs [version] [older version]
```

The install itself, from Node with the app's own modules: install (and update
from an older version), repair, rollback from a version that doesn't start,
the service restarting, a cut ssh connection, an app version npm doesn't have
yet, and uninstall keeping the data.

```sh
pnpm build && pnpm build:server
OMB_SSH_INSTALL_ELECTRON_E2E=1 node deploy/e2e/ssh-install-electron.mjs [--keep] [--shots DIR]
```

The real desktop app: this checkout's Electron main module in packaged mode
with its built pages and server, a throwaway profile, HOME and data folder, a
mock keychain, its own ports, and its Node sockets limited to this computer.
It drives the app's window: Settings → Devices → Add a device → Your own
server → `e2e-box` → Set up; the session cookie is checked; Open lands the
window on the server, signed in; the app quits and starts again (as a newer
version) and the window is back on the server, signed in, through a reopened
tunnel; the server's row offers Update, pressing it brings the server to the
app's version, and the row stops offering it at once; Uninstall on the row asks
first, then stops the service, keeps the data and removes the row. Screenshots
of each step go to `--shots`.

The app's windows show on screen while it runs. On Linux it draws on
`$DISPLAY`, so it runs under `xvfb-run` too. Not covered: a macOS or Linux
x64 machine as the server, Windows as the client, or a server reached over the
internet.
