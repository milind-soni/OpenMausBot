import assert from "node:assert/strict";
import test from "node:test";
import { accessToken, fixture } from "./fixtures/cloud-account.mjs";

test("meeting routing access: its own route and token kind, null without Pro or Max or the service", async t => {
  const f = await fixture(t);
  await f.connect();
  const token = `omb_md_${"a".repeat(43)}`, url = `${f.origin}/api/cloud/services/decider`;
  f.meeting = { status: 200, body: { cloudContractVersion: 1, url, token } };
  assert.deepEqual(await f.client.xResearchAccess(true), { url, token });
  assert.ok(f.requests.some(r => r.route === "/api/cloud/desktop/services/meeting" && r.method === "POST" && r.token === `Bearer ${accessToken}`));
  f.meeting = { status: 200, body: { cloudContractVersion: 1, url, token: `omb_xd_${"a".repeat(43)}` } }; await assert.rejects(f.client.xResearchAccess(true), /Invalid/);
  f.meeting = { status: 402, body: { error: "subscription_inactive" } }; assert.equal(await f.client.xResearchAccess(true), null);
  f.meeting = { status: 404, body: { error: "unsupported" } }; assert.equal(await f.client.xResearchAccess(true), null);
});
