// Main's side of setting up a server over ssh: the ssh client, its tunnels and the install, joined to the saved list.
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { createServerInstall, installServerInstall } from "./server-install.mjs";
import { createSshClient } from "./ssh-client.mjs";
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

/**
 * `userData`: this app's folder. `state()` / `persist(next)`: the saved list as main holds it. `withSsh`: from
 * environments.cjs. `forget(id)`: main's own removal. `sessionFetch`: the window's session. `ports()`: this app's own
 * loopback ports, which a tunnel must never take. `tunnelsChanged()`: a tunnel came up or went down.
 */
export function setUpServerInstall({ ipcMain, guard, send, userData, state, persist, withSsh, forget, sessionFetch, version, ports = () => [], ownEnvironmentId, tunnelsChanged = () => {}, log = () => {} }) {
  const client = createSshClient({ dir: join(userData, "ssh-servers") });
  let channels = null;
  const tunnels = createSshTunnels({ client, log, onChange: (view) => { channels?.tunnelsChanged(view); tunnelsChanged(view); } });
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
    onChange: (view) => channels?.stateChanged(view),
  });
  channels = installServerInstall({ ipcMain, guard, send, install, tunnels, client, forget });
  return {
    sync: (environments) => tunnels.sync(environments),
    view: () => tunnels.view(),
    ready: (id, ms) => tunnels.ready(id, ms),
    stopAll: () => tunnels.stopAll(),
  };
}
