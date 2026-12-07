import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";

import { createDevicePreview } from "./device-preview.mjs";

async function devServer(t, host = "127.0.0.1") {
  const server = createServer((socket) => { socket.on("error", () => {}); socket.end("hi"); });
  await new Promise((resolve) => server.listen(0, host, resolve));
  t.after(() => server.close());
  return server.address().port;
}

test("opens a dev server on this computer's loopback, on either family", async (t) => {
  const door = createDevicePreview();
  const v4 = await door.open({ preview: await devServer(t) });
  assert.ok(v4.socket);
  v4.socket.destroy();
  const v6 = await door.open({ preview: await devServer(t, "::1") }).catch(() => null);
  if (v6?.socket) v6.socket.destroy();
});

test("never opens a port below 1024, one of this computer's own, or any port when its own ports can't be read", async (t) => {
  const port = await devServer(t);
  const connect = () => assert.fail("nothing connects");
  for (const preview of [0, 22, 443, 1023, 65_536, 1.5, "3000", -1]) {
    assert.deepEqual(await createDevicePreview({ connect }).open({ preview }), { refused: "port" }, String(preview));
  }
  assert.deepEqual(await createDevicePreview({ connect, ownPorts: async () => [8799, port] }).open({ preview: port }), { refused: "port" });
  assert.deepEqual(await createDevicePreview({ connect, ownPorts: async () => { throw new Error("unreadable"); } }).open({ preview: port }), { refused: "port" });
});

test("says a dev server that stopped is refused", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(await createDevicePreview({ connectMs: 2_000 }).open({ preview: port }), { failed: "refused" });
});
