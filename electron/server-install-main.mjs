// Main's side of setting up a server over ssh: the ssh client, its tunnels and the install, joined to the saved list.
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { createServerInstall, installServerInstall } from "./server-install.mjs";
import { createSshClient } from "./ssh-client.mjs";
import { createSshLaunch, launchFallbackFile } from "./ssh-launch.mjs";
import { createSshTunnels } from "./ssh-tunnels.mjs";

/** A port free on this computer's loopback now, never this app's own server's. */
export function freeLoopbackPort(avoid = () => []) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => (avoid().includes(port) ? freeLoopbackPort(avoid).then(resolve, reject) : resolve(port)));
    });
  });
}

/** Calls `opened(id)` for each tunnel that has just come up, and `finished(id)` for each setup that has just finished. */
export function watchServers({ opened, finished }) {
  let up = new Set();
  let status = "idle";
  return {
    tunnels(view) {
      const now = new Set(Object.entries(view).filter(([, tunnel]) => tunnel.state === "up").map(([id]) => id));
      for (const id of now) if (!up.has(id)) opened(id);
      up = now;
    },
    install(view) {
      if (view.status === "done" && status !== "done" && view.result?.id) finished(view.result.id);
      status = view.status;
    },
  };
}

/**
 * `userData`: this app's folder. `state()` / `persist(next)`: the saved list as main holds it. `withSsh`: from
 * environments.cjs. `forget(id)`: main's own removal. `sessionFetch`: the window's session. `ports()`: this app's own
 * loopback ports, which a tunnel must never take. `recheck(id)`: Settings → Servers' check of that server, now.
 * `switchTo(id)`, `dialog`, `parent()`, `showingLocal()`, `t`: main's switch, Electron's dialog, the main window, whether it
 * shows This computer's page, and main's words, for a launch onto a server that doesn't answer (ssh-launch.mjs).
 * `tunnelsChanged()`: a tunnel came up or went down.
 */
export function setUpServerInstall({ ipcMain, guard, send, userData, state, persist, withSsh, forget, sessionFetch, version, ports = () => [], ownEnvironmentId, recheck = () => {}, switchTo = async () => {}, dialog = null, parent = () => null, showingLocal = () => true, t = (key) => key, tunnelsChanged = () => {}, log = () => {} }) {
  const client = createSshClient({ dir: join(userData, "ssh-servers") });
  let channels = null;
  let launch = null;
  const watch = watchServers({ opened: (id) => recheck(id), finished: (id) => recheck(id) });
  const tunnels = createSshTunnels({ client, log, onChange: (view) => { channels?.tunnelsChanged(view); watch.tunnels(view); launch?.tunnelsChanged(view); tunnelsChanged(view); } });
  launch = createSshLaunch({ tunnels, entries: () => state().environments, activeId: () => state().activeId, showingLocal, switchTo, dialog, parent, t, log,
    store: launchFallbackFile(join(userData, "ssh-servers", "launch-fallback.json")) });
  const install = createServerInstall({
    client, tunnels, version, sessionFetch, ownEnvironmentId,
    environments: () => state().environments,
    save: (entry) => {
      const next = withSsh(state(), entry, () => entry.id);
      persist(next);
      return next.environments.find((saved) => saved.origin === entry.origin)?.id ?? entry.id;
    },
    deviceLabel: hostname().replace(/\.local$/i, "").slice(0, 60) || "MausBot app",
    freePort: () => freeLoopbackPort(ports),
    newId: () => randomUUID(),
    onChange: (view) => { channels?.stateChanged(view); watch.install(view); },
  });
  channels = installServerInstall({ ipcMain, guard, send, install, tunnels, client, forget });
  return {
    /** `activeId`: the place on screen, when the saved list changed. */
    sync: (environments, activeId) => { tunnels.sync(environments); launch.placeChanged(activeId); },
    view: () => tunnels.view(),
    ready: (id, ms) => tunnels.ready(id, ms),
    /** At launch, the window onto a server set up over ssh (ssh-launch.mjs). */
    openAtLaunch: (win, entry) => launch.open(win, entry),
    stopAll: () => tunnels.stopAll(),
  };
}
