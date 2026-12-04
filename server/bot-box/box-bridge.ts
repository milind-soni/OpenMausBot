// Runs inside a bot box when the image has no socat, or when the box has a relay: listens on loopback ports and forwards
// each connection to a unix socket bound into the box, dials the relay socket, then runs the engine with the box's stdio
// and exits with its status.
//   node box-bridge.js --bridge=3128=/run/omb/egress.sock --bridge=8799=/run/omb/harness.sock [--relay=/run/omb/relay.sock] -- claude -p ...
import { spawn } from "node:child_process";
import { connect, createServer, type Server } from "node:net";

import { dialRelay } from "./relay.ts";

export interface BridgeSpec { port: number; socket: string }

export function parseBridgeArgs(argv: readonly string[]): { bridges: BridgeSpec[]; relay?: string; clearRunAsNode?: boolean; command: string[] } {
  const bridges: BridgeSpec[] = [];
  let relay: string | undefined;
  let clearRunAsNode = false;
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") { index++; break; }
    if (arg === "--clear-run-as-node") { clearRunAsNode = true; continue; }
    const relayMatch = /^--relay=(.+)$/.exec(arg);
    if (relayMatch) { relay = relayMatch[1]!; continue; }
    const match = /^--bridge=(\d{1,5})=(.+)$/.exec(arg);
    if (!match) throw new Error(`box-bridge: unexpected argument ${arg}`);
    bridges.push({ port: Number(match[1]), socket: match[2]! });
  }
  return { bridges, ...(relay ? { relay } : {}), ...(clearRunAsNode ? { clearRunAsNode: true } : {}), command: argv.slice(index) };
}

/** Listens on 127.0.0.1:port and pipes each connection to the socket; resolves once listening. */
export function openBridge(spec: BridgeSpec): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((client) => {
      const upstream = connect(spec.socket);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      upstream.once("connect", () => { client.pipe(upstream); upstream.pipe(client); });
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    server.once("error", reject);
    server.listen(spec.port, "127.0.0.1", () => { server.off("error", reject); resolve(server); });
  });
}

export async function runBridged(argv: readonly string[]): Promise<number> {
  const { bridges, relay, clearRunAsNode, command } = parseBridgeArgs(argv);
  if (!command.length) throw new Error("box-bridge: no command after --");
  const servers = await Promise.all(bridges.map(openBridge));
  for (const server of servers) server.unref();
  if (relay) dialRelay(relay);
  const spawnOptions = clearRunAsNode
    ? { stdio: "inherit" as const, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "ELECTRON_RUN_AS_NODE")) }
    : { stdio: "inherit" as const };
  const child = spawn(command[0]!, command.slice(1), spawnOptions);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { try { child.kill(signal); } catch {} });
  return new Promise((resolve) => {
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + 15 : 1)));
  });
}

if (process.argv[1] && /box-bridge\.[jt]s$/.test(process.argv[1])) {
  runBridged(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
