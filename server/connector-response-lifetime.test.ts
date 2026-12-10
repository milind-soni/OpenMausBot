import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "connector-proxy.ts");
let child: ChildProcessWithoutNullStreams | undefined;
let server: Server | undefined;

afterEach(async () => {
  child?.kill("SIGKILL");
  child = undefined;
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
});

it.each([
  { scenario: "HTTP error", status: 503, length: 1024, bytes: 1, error: "HTTP 503" },
  { scenario: "oversized Content-Length", status: 200, length: 20 * 1024 * 1024 + 1, bytes: 1, error: "exceeded 20 MB" },
  { scenario: "oversized chunked body", status: 200, length: undefined, bytes: 20 * 1024 * 1024 + 1, error: "exceeded 20 MB" },
])("closes the rejected upstream body for $scenario", async ({ status, length, bytes, error }) => {
  let closed!: () => void;
  const bodyClosed = new Promise<void>((resolve) => { closed = resolve; });
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.once("close", closed);
      response.writeHead(status, { "content-type": "application/json", ...(length === undefined ? {} : { "content-length": length }) });
      response.write(Buffer.alloc(bytes, "{"));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not listen");
  child = spawn(process.execPath, ["--experimental-strip-types", ENTRY], {
    env: { ...process.env, OMB_CONNECTOR_UPSTREAM_URL: `http://127.0.0.1:${address.port}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const reply = once(lines, "line");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "FIXTURE_TOOL", arguments: {},
  } }) + "\n");
  const answer = JSON.parse((await reply)[0]);
  expect(answer.result.isError).toBe(true);
  expect(answer.result.content[0].text).toContain(error);
  await bodyClosed;
  expect(child.exitCode).toBeNull();
});
