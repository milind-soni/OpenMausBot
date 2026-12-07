// A lent computer's door for a site its lent commands serve: the bots' browser on the person's own server opens this
// computer's loopback on that site's port. Security: lending opens it only while this computer lends its commands to
// that server, which already reach every loopback port here; it never opens a port below 1024 or one of this
// computer's own (its OpenMausBot servers' and Chrome's DevTools port).
import { connect as tcpConnect } from "node:net";

const CONNECT_MS = 5_000;
const LOOPBACK = Object.freeze(["127.0.0.1", "::1"]);
const FIRST_PORT = 1024;

const sitePort = (port) => Number.isInteger(port) && port >= FIRST_PORT && port < 65_536;

/**
 * `open({ preview: port })` answers `{ socket }` once a loopback address here accepts it, `{ refused: "port" }` for a
 * port it never opens, or `{ failed }`. `ownPorts()`: this computer's own ports, read at each opening.
 */
export function createDevicePreview({ ownPorts = async () => [], connect = tcpConnect, connectMs = CONNECT_MS } = {}) {
  const attempt = (host, port) => new Promise((settle) => {
    const socket = connect({ host, port });
    const done = (result) => { clearTimeout(timer); socket.off("connect", opened); socket.off("error", failed); settle(result); };
    const opened = () => done({ socket });
    const failed = (error) => { socket.destroy(); done({ failed: error?.code === "ECONNREFUSED" ? "refused" : "unreachable" }); };
    const timer = setTimeout(() => { socket.destroy(); done({ failed: "timeout" }); }, connectMs);
    socket.once("connect", opened);
    socket.once("error", failed);
  });
  return {
    async open({ preview: port }) {
      if (!sitePort(port)) return { refused: "port" };
      const own = await Promise.resolve().then(ownPorts).catch(() => null);
      if (!Array.isArray(own) || own.includes(port)) return { refused: "port" };
      let last = { failed: "refused" };
      for (const host of LOOPBACK) {
        last = await attempt(host, port);
        if (last.socket) return last;
      }
      return last;
    },
  };
}
