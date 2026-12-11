import { createServer } from "node:http";
import { expect, it } from "vitest";
import { localActionClientFromEnv } from "./agents-client.ts";
import { readBody } from "../harness/http.ts";

it("does not create a local action client from standing agents credentials or a nonloopback origin", () => {
  expect(localActionClientFromEnv({
    OMB_HARNESS_URL: "http://127.0.0.1:8799",
    OMB_COMMS_TOKEN: "ordinary",
    OMB_LOCAL_TURN_ACTION: "1",
  })).toBeNull();
  for (const origin of ["http://example.invalid", "http://127.0.0.1/base", "http://user@127.0.0.1", "https://127.0.0.1"]) {
    expect(localActionClientFromEnv({
      OMB_HARNESS_URL: origin, OMB_LOCAL_TURN_ACTION: "1", OMB_LOCAL_TURN_ACTION_TOKEN: "fixture",
    })).toBeNull();
  }
});

it("sends one POST with only the action bearer and never retries a refused or lost response", async () => {
  let requests = 0;
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    requests++;
    received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: await readBody(req) });
    if (requests === 1) return res.writeHead(409, { "content-type": "application/json" }).end('{"error":"handoff_conflict"}');
    if (requests === 2) return req.socket.destroy();
    res.writeHead(200, { "content-type": "application/json" });
    if (requests === 3) return res.end('{"outcome":"completed","note":123}');
    if (requests === 4) return res.end(JSON.stringify({ outcome: "completed", result: { value: "x".repeat(3000) } }));
    return res.end('{"outcome":"completed","result":{"observation":"benign"}}');
  });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (typeof address === "object" && address) resolve(address.port);
        else reject(new Error("fixture missing loopback address"));
      });
    });
    const client = localActionClientFromEnv({
      OMB_HARNESS_URL: `http://127.0.0.1:${port}`, OMB_COMMS_TOKEN: "ordinary",
      OMB_LOCAL_TURN_ACTION: "1", OMB_LOCAL_TURN_ACTION_TOKEN: "per-turn-fixture",
    });
    expect(client).not.toBeNull();
    if (!client) throw new Error("missing action client");
    expect(await client({ name: "sample" })).toEqual({ outcome: "refused", error: "handoff_conflict" });
    expect(await client({ name: "second" })).toEqual({ outcome: "unknown" });
    expect(await client({ name: "malformed success" })).toEqual({ outcome: "unknown" });
    expect(await client({ name: "overlong" })).toEqual({ outcome: "unknown" });
    expect(await client({ name: "benign" })).toEqual({ outcome: "completed", result: { observation: "benign" } });
    expect(received).toEqual(["sample", "second", "malformed success", "overlong", "benign"].map((name) => ({
      method: "POST", url: "/api/internal/local-turn-action", auth: "Bearer per-turn-fixture", body: { payload: { name } },
    })));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
