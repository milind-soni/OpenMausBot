// Which of the person's other places may run commands on this computer now, told to the local server over the private
// parent port when it changes and when a server starts. Work that reaches this computer over a link follows it
// (server/bot-link/far-side.ts); until the server hears it, the server holds every place off.
// - `on`: the person's own Clouds ("Let Clouds run commands on this computer", on and not paused).
// - `places`: each server of their own whose own grant lends the terminal (Settings → Servers), by its place key, with
//   `cloud` beside them. Left out while no server has one.
// Security: a server's commands come only from that server's own grant. The Clouds' switch, which turning "My places
// work together" on also sets, never grants one.
import { placeKey } from "./bot-link-address.mjs";

/** @param {{ server: () => { postMessage(message: unknown): void } | null, log: (line: string) => void }} options */
export function createLinkCommandsFact({ server, log }) {
  let fact = { on: false };
  let sent = null;
  const send = () => {
    const proc = server();
    if (!proc) return;
    const message = { type: "openmausbot:link-commands", ...fact }, said = JSON.stringify(message);
    if (sent?.proc === proc && sent.said === said) return;
    try {
      proc.postMessage(message);
      sent = { proc, said };
    } catch (error) {
      log(`link commands fact sync failed: ${error?.message ?? error}`);
    }
  };
  return {
    /** Lending's summary (computer-sharing.mjs): its terminal switch for the Clouds, the servers of the person's own
     * that are lent the terminal (`serverCommands`, by their identity), and whether lending is paused. */
    observe(summary) {
      const live = Boolean(summary && typeof summary === "object" && summary.paused !== true);
      const on = live && summary.terminal === true;
      const servers = live && Array.isArray(summary.serverCommands) ? summary.serverCommands.filter(id => typeof id === "string" && id) : [];
      fact = servers.length ? { on, places: { cloud: on, ...Object.fromEntries(servers.map(id => [`s${placeKey(id)}`, true])) } } : { on };
      send();
    },
    serverStarted() {
      sent = null;
      send();
    },
  };
}
