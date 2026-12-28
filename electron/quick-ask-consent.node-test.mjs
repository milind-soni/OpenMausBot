import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as consent from "./room-speech-consent.mjs";

for (const paired of [true, false]) {
  for (const result of ["send", "cancel", "navigation", "disconnect", "changed readers", "dismiss"]) {
    test("Quick asks " + (paired ? "paired " : "signed in ") + result, { timeout: 5000 }, async () => {
      const origin = paired ? "http://127.0.0.1:2345" : "https://team.example.invalid";
      const page = Object.assign(new EventEmitter(), { getURL: () => origin + "/", isDestroyed: () => false });
      const link = new AbortController(), session = new AbortController();
      const shown = Promise.withResolvers(), decision = Promise.withResolvers();
      const posts = [];
      const data = { botId: "ada", name: "Ada", threadId: "one", title: "Quick asks",
        people: [{ email: "pat@example.invalid" }], audience: "a".repeat(64), ...(paired ? { paired } : {}) };
      const target = { origin, page, server: "Office", signal: link.signal };
      const text = "Private words";
      const approve = async (call, reviewed) => {
        assert.equal(call.audience, data.audience);
        assert.deepEqual(reviewed, { text, sendId: "unique" });
        return "approved";
      };
      const send = consent.createQuickAskConsent({
        page, approve, ...(paired ? { paired: target } : { signedIn: target }),
        dialog: { showMessageBox(_parent, options) { shown.resolve(options); return decision.promise; } },
        parent: {}, t: (key, vars) => vars ? JSON.stringify(vars) : key,
        fetch: async (url, init) => {
          assert.equal(url, origin + "/api/bots/ada/speech");
          const body = JSON.parse(init.body);
          posts.push(body);
          return Response.json(body.text ? { unconfirmed: false } : data, { status: body.text ? 202 : 200 });
        },
      });
      const pending = send({ chat: { botId: "ada", threadId: "one" }, text, sendId: "unique", signal: session.signal });
      const box = await shown.promise;
      for (const part of [paired ? "Office" : origin, "Ada", "Quick asks", "pat@example.invalid", text]) {
        assert.ok(box.detail.includes(part));
      }
      assert.equal(box.defaultId, 0);
      assert.equal(box.cancelId, 0);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].text, undefined);
      if (result === "navigation") page.emit("did-start-navigation");
      if (result === "disconnect") link.abort();
      if (result === "dismiss") session.abort();
      if (result === "changed readers") data.people = [];
      decision.resolve({ response: result === "cancel" ? 0 : 1 });
      assert.equal(await pending, result === "send");
      const messages = posts.filter(p => p.text);
      assert.deepEqual(messages, result === "send" ? [{ ...posts[0], grant: "approved", audience: data.audience, text, sendId: "unique" }] : []);
      assert.equal(page.listenerCount("did-start-navigation"), 0);
    });
  }
}
