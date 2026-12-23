import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { FETCH_WAITS_MS, patience, patientDispatcher } from "./patient-fetch.mjs";

/** A server that answers only after `ms`, as one that makes a backup before it answers. */
async function slowServer(ms) {
  const server = createServer((req, res) => { req.resume(); setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"id":"done"}'); }, ms); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

test("a request given a long time waits that long for its answer's headers, past where fetch's own wait would end", async (t) => {
  const server = await slowServer(2_500);
  t.after(server.close);
  // Fetch's own wait, shortened here as its 5 minutes would be: the answer comes too late.
  await assert.rejects(fetch(server.url, { dispatcher: patientDispatcher(100) }), (error) => error?.cause?.code === "UND_ERR_HEADERS_TIMEOUT");
  // Given longer, the same request gets its answer.
  const answer = await fetch(server.url, { method: "POST", body: "{}", dispatcher: patientDispatcher(60_000), signal: AbortSignal.timeout(60_000) });
  assert.deepEqual(await answer.json(), { id: "done" });
});

test("only a request that may take longer than fetch's own wait gets a dispatcher of its own", () => {
  assert.deepEqual(patience(120_000), {});
  assert.deepEqual(patience(FETCH_WAITS_MS), {});
  assert.equal(typeof patience(60 * 60_000).dispatcher?.dispatch, "function");
});
