// What a copy leaves of My Cloud's own beside its bots (cloud-send-kinds.mjs): a conversation's setting goes once, so one
// cleared on My Cloud stays cleared; a bot My Cloud already held, listed or not, is told as one it had, never as one a
// copy brought.
import assert from "node:assert/strict";
import test from "node:test";

import { createMoveKinds } from "./cloud-send-kinds.mjs";

const reply = (status, body) => ({ status, ok: status < 400, body });

function kinds({ here = [], there = new Map(), kept = {} } = {}) {
  const sent = [];
  const record = { settings: {}, brought: {}, ...kept };
  const moveKinds = createMoveKinds({
    localJson: async (route) => (route.startsWith("/api/cloud-send/chats") ? { v: 1, conversations: here } : {}),
    localBytes: async () => null, localSend: async () => ({ ok: true, status: 200 }),
    entry: () => record, persist: () => {}, progress: () => {}, refusal: (_answer, fallback) => fallback,
  });
  const session = {
    call: async (method, route, body) => {
      if (method === "GET" && route === "/api/cloud-send/chats") return reply(200, { v: 1, conversations: [...there].map(([threadId, settings]) => ({ threadId, settings })) });
      if (method === "POST" && route === "/api/cloud-send/chats/settings") {
        sent.push(...body.conversations);
        for (const { threadId, settings } of body.conversations) for (const [key, value] of Object.entries(settings)) if (there.get(threadId)[key] === undefined) there.get(threadId)[key] = value;
        return reply(200, { v: 1, changed: body.conversations.length });
      }
      if (method === "POST" && route === "/api/cloud-send/copied") { sent.push(body); return reply(200, { v: 1 }); }
      return reply(200, {});
    },
  };
  return { moveKinds, session, sent, record };
}

test("a copy sends a conversation's setting once: cleared on My Cloud, it stays cleared; a new one still goes", async () => {
  const here = [{ bot: "ember", threadId: "t1", settings: { snoozedUntil: 5 } }];
  const there = new Map([["t1", {}]]);
  const side = kinds({ here, there });
  const ctx = (copy) => ({ copy, session: side.session, origin: "o", result: { notes: [], failed: [] } });
  await side.moveKinds.moveSettings(ctx(true));
  assert.deepEqual(there.get("t1"), { snoozedUntil: 5 });
  there.set("t1", {});
  side.sent.length = 0;
  await side.moveKinds.moveSettings(ctx(true));
  assert.deepEqual(side.sent, [], "cleared there, nothing is sent");
  here[0].settings.projectId = "p1";
  await side.moveKinds.moveSettings(ctx(true));
  assert.deepEqual(side.sent, [{ threadId: "t1", settings: { projectId: "p1" } }], "only the one it never sent");
  assert.deepEqual(there.get("t1"), { projectId: "p1" });
  // One My Cloud set itself before the copy saw it is its own too: cleared later, it is not sent.
  const own = kinds({ here: [{ bot: "ember", threadId: "t2", settings: { snoozedUntil: 5 } }], there: new Map([["t2", { snoozedUntil: 9 }]]) });
  await own.moveKinds.moveSettings({ copy: true, session: own.session, origin: "o" });
  assert.deepEqual(own.record.settings, { t2: ["snoozedUntil"] });
  // A move goes on carrying whatever My Cloud lacks, as before.
  side.sent.length = 0;
  there.set("t1", {});
  await side.moveKinds.moveSettings(ctx(false));
  assert.deepEqual(side.sent, [{ threadId: "t1", settings: { snoozedUntil: 5, projectId: "p1" } }]);
});

test("a bot My Cloud held before the pass, listed or not, is told as one it had; one a copy made is told as brought", async () => {
  const side = kinds({ kept: { brought: { "bot:new": true } } });
  const ctx = { copy: true, session: side.session, origin: "o", result: { notes: [], failed: [] }, planned: new Map(), from: { environmentId: "env-1", label: "Mac" },
    cloudItems: new Map([["bot:listed", {}]]), held: new Set(["quiet"]) };
  await side.moveKinds.copied(ctx, [{ id: "listed" }, { id: "quiet" }, { id: "new" }]);
  assert.deepEqual(side.sent.map(({ bots, seen }) => ({ bots, seen })), [{ bots: ["new"], seen: ["listed", "quiet"] }]);
});

test("a copy that connects 1Password where My Cloud kept choices from one disconnected there says it replaced them", async () => {
  const { createCredentialSends } = await import("./cloud-send-credentials.mjs");
  const run = async (had, state = "only-here") => {
    const notes = [];
    const sends = createCredentialSends({ handoff: async () => ({ onePassword: { token: "ops_fake", grants: {}, itemGrants: {} } }), refusedError: (_c, _a, m) => new Error(m), CloudSendError: Error, sentence: (v) => v, done: () => {} });
    const session = { call: async (method, route) => (route === "/api/logins/1password/items" ? reply(200, { items: 0, ...(had === undefined ? {} : { had }) }) : reply(200, {})) };
    await sends.sendOnePassword({ copy: true, session, cloudBots: new Set(), result: { notes, failed: [] } }, { key: "1password", state, parts: ["token", "vaults"] });
    return notes;
  };
  assert.deepEqual(await run(3), [{ kind: "1password-replaced" }]);
  assert.deepEqual(await run(0), []);
  assert.deepEqual(await run(undefined), [], "an older Cloud does not say, and nothing is claimed");
});

test("credentials both sides hold alike, by fingerprint, are agreement: proof, and no longer My Cloud's own", async () => {
  const { agreeSecrets } = await import("./cloud-send-check.mjs");
  const kept = { proof: {}, theirs: { "login:ex.test|ops": ["saved"], "bot:x": ["soul"] } };
  const there = { items: [{ key: "login:ex.test|ops", kind: "login", parts: { saved: "c1" } }] };
  assert.equal(agreeSecrets(kept, ["login:ex.test|ops", "key:openai"], there), true);
  assert.deepEqual(kept, { proof: { "login:ex.test|ops": { saved: "c1" } }, theirs: { "bot:x": ["soul"] } });
  assert.equal(agreeSecrets(kept, ["login:ex.test|ops"], there), false);
});

test("two logins here of one account both go, and are said once; another of the account that is this computer's own, unchanged there, holds nothing back", async () => {
  const { holdSameAccount, planSend } = await import("./cloud-send-parts.mjs");
  const login = (key, saved) => ({ key, kind: "login", label: key.split("|").at(-1), detail: "ops", id: key, parts: { saved } });
  const mine = { v: 1, items: [login("login:ex.test|ops", "l1"), login("login:ex.test|ops|app.ex.test", "l2")] };
  const first = holdSameAccount(planSend({ local: mine, cloud: { v: 1, items: [] } }), { proof: {}, theirs: {} }, mine, { v: 1, items: [] });
  assert.equal(first.held, false);
  assert.deepEqual(first.twins.map((twin) => twin.labels), [["ops", "app.ex.test"]]);
  // Both arrived; later one changes here. The other is this computer's as it put it there: no obstacle.
  const theirs = { v: 1, items: [login("login:ex.test|ops", "c1"), login("login:ex.test|ops|app.ex.test", "c2")] };
  const kept = { proof: { "login:ex.test|ops": { saved: "c1" }, "login:ex.test|ops|app.ex.test": { saved: "c2" } }, theirs: {} };
  const changed = { v: 1, items: [login("login:ex.test|ops", "l1b"), login("login:ex.test|ops|app.ex.test", "l2")] };
  const planned = planSend({ local: changed, cloud: theirs, sent: { "login:ex.test|ops": { saved: ["l1", "c1"] }, "login:ex.test|ops|app.ex.test": { saved: ["l2", "c2"] } } });
  assert.equal(holdSameAccount(planned, kept, changed, theirs).held, false);
  assert.deepEqual(kept.theirs, {});
  // Changed on My Cloud, the other is My Cloud's own: held.
  kept.proof["login:ex.test|ops|app.ex.test"].saved = "c0";
  assert.equal(holdSameAccount(planSend({ local: changed, cloud: theirs, sent: { "login:ex.test|ops": { saved: ["l1", "c1"] } } }), kept, changed, theirs).held, true);
});
