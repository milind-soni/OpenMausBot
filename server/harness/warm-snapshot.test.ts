import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { json, onJsonBody } from "./http.ts";
import { offerWarmSnapshot } from "./warm-snapshot.ts";

function reply(validator: string, scope: string, visible = true, status = 200, text = "private") {
  let code = 0, headers: Record<string, string> = {}, body = "";
  const res = {
    writeHead(next: number, sent: Record<string, string>) { code = next; headers = sent; },
    end(data = "") { body = data; },
  } as unknown as ServerResponse;
  offerWarmSnapshot(res, validator, scope);
  if (!visible) onJsonBody(res, () => ({ cursor: "run:1", bots: [] }));
  json(res, status, { cursor: "run:1", bots: [text] });
  return { code, key: headers["x-omb-warm"], body };
}

it("binds reuse to the authenticated session and final JSON after visibility filters", () => {
  const { key } = reply("v1", "alice");
  const validator = createHash("sha256").update(key!).digest("hex");
  expect(reply(validator, "alice").code).toBe(204);
  expect(reply(validator, "bob").code).toBe(200);
  const filtered = reply(validator, "alice", false);
  expect(filtered.code).toBe(200);
  expect(filtered.body).not.toContain("private");
  expect(filtered.key).not.toBe(key);
  expect(reply(validator, "alice", true, 401).key).toBeUndefined();
  expect(reply("invalid", "alice").key).toBeUndefined();
  expect(reply("v1", "alice", true, 200, "😀".repeat(270000)).key).toBeUndefined();
});
