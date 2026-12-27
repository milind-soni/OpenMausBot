import type { Duplex } from "node:stream";
import { credentialHash, keyId, psk } from "./credentials.ts";
import { parseDescriptor } from "./descriptor.ts";
import { TRANSPORT_DIRECT } from "./noise.ts";
import { dial, type DialOptions } from "./phone.ts";

interface Connection {
  closed: Promise<number>;
  openStream(): Duplex;
  shutdown(): void;
}

/** One direct connection per paired desktop. A new request can reconnect, never replay a previous request. */
export function desktopSession(
  access: { endpoint: string; token: string; e2e: unknown },
  connect: (options: DialOptions) => Promise<Connection> = dial,
  onReconnect?: () => void,
) {
  const descriptor = parseDescriptor(access.e2e);
  const target = new URL(access.endpoint);
  if (descriptor.outcome !== "ok" || target.origin !== access.endpoint ||
      target.protocol !== "http:" || !target.hostname.endsWith(".ts.net")) {
    throw new Error("Invalid direct desktop pairing");
  }
  target.protocol = "ws:";
  target.pathname = "/v1/e2e";
  const remoteStatic = descriptor.transportKey;
  const options = {
    url: target.href, remoteStatic, transportByte: TRANSPORT_DIRECT, app: "desktop/1",
    psk: psk(credentialHash(access.token), keyId(remoteStatic)),
  } as const;
  let stopped = false, disconnected = false;
  let lifetime = new AbortController();
  let pending: Promise<Connection> | undefined;
  function start() {
    const attempt = connect(options);
    const clear = () => {
      if (pending !== attempt) return;
      pending = undefined;
      disconnected = true;
      const previous = lifetime;
      lifetime = new AbortController();
      previous.abort();
    };
    void attempt.then(connection => {
      void connection.closed.then(clear, clear);
      if (disconnected && !stopped && pending === attempt) {
        disconnected = false;
        onReconnect?.();
      }
    }, clear);
    return attempt;
  }
  return {
    speechHost: "desktop:" + keyId(remoteStatic).toString("hex"),
    get signal() { return lifetime.signal; },
    async openStream() {
      if (stopped) throw new Error("Desktop pairing closed");
      const connection = await (pending ??= start());
      if (stopped) throw new Error("Desktop pairing closed");
      return connection.openStream();
    },
    shutdown() {
      if (stopped) return;
      stopped = true;
      lifetime.abort();
      void pending?.then(connection => connection.shutdown(), () => {});
      pending = undefined;
    },
  };
}
