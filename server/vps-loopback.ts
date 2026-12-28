import { request } from "node:http";
import { createConnection, createServer, type AddressInfo } from "node:net";

export function unusedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      // SAFETY: bound to an IPv4 TCP address above, so Node returns AddressInfo, not a socket path.
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => {
        if (error) reject(error);
        else if (port >= 1024) resolve(port);
        else reject(new Error("could not reserve a VPS viewer port"));
      });
    });
  });
}

export function loopbackAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (answer: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(answer);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(250, () => finish(false));
  });
}

export function loopbackHttpAnswers(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const req = request({ host: "127.0.0.1", port, path: "/vnc.html", method: "GET" }, (res) => {
      res.destroy();
      finish(res.statusCode !== undefined);
    });
    const finish = (answer: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(answer);
    };
    timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, Math.max(1, timeoutMs));
    req.once("error", () => finish(false));
    req.end();
  });
}
