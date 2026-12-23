import assert from "node:assert/strict";
import test from "node:test";

import { openStartPlace } from "./start-place.mjs";

/** A launch: the home window's word on each place (`opens`), the workspaces that open (`workspaces`), the servers that answer. */
function launch({ remembered = null, kind = "cloud", opens = {}, workspaces = ["default", "work"], servers = [], declined = {}, profiles = true, stayed = null } = {}) {
  const w = { remembered, steps: [], forgot: 0, windows: 0 };
  const args = {
    home: {
      refresh: async () => { w.steps.push("refresh"); return { kind }; },
      show: async () => { w.steps.push("show"); },
      opensNow: (ask) => { const key = ask === "cloud" ? "cloud" : ask.team ?? ask.cloud; return key in opens ? opens[key] : true; },
    },
    places: { remembered: () => w.remembered, remember: (place) => { w.remembered = place; w.forgot++; } },
    profiles: profiles ? { open: async (id) => { w.steps.push(`profile:${id}`); return workspaces.includes(id); }, stayed: () => stayed } : null,
    ensureWindow: () => { w.windows++; },
    server: async (id) => { w.steps.push(`server:${id}`); if (id === "throws") throw new Error("boom"); return declined[id] ?? servers.includes(id); },
  };
  w.run = () => openStartPlace(args);
  return w;
}

test("a launch reopens the place open when the app closed: This Mac, a named workspace, a server, a team or another Cloud", async () => {
  for (const [remembered, step] of [[{ profile: "default" }, "profile:default"], [{ profile: "work" }, "profile:work"], [{ server: "env-1" }, "server:env-1"]]) {
    const w = launch({ remembered, servers: ["env-1"] });
    assert.equal(await w.run(), "remembered", step);
    assert.deepEqual(w.steps, ["refresh", step], "nothing else opens first");
    assert.equal(w.forgot, 0);
  }
  for (const remembered of [{ team: "team-acme" }, { cloud: "c-b" }]) {
    const w = launch({ remembered });
    assert.equal(await w.run(), "remembered");
    assert.deepEqual(w.steps, ["refresh", "show"], "the window opens the remembered Cloud itself");
  }
  const none = launch();
  assert.equal(await none.run(), "home");
  assert.deepEqual(none.steps, ["refresh", "show"]);
});

test("one that can't open now falls back to My Cloud and is forgotten: a removed workspace, a server that doesn't answer, an ended Cloud", async () => {
  for (const [remembered, extra] of [[{ profile: "gone" }, {}], [{ server: "env-9" }, {}], [{ server: "throws" }, {}], [{ cloud: "c-ended" }, { opens: { "c-ended": false } }], [{ team: "team-x" }, { opens: { "team-x": false } }]]) {
    const w = launch({ remembered, ...extra });
    assert.equal(await w.run(), "cloud", JSON.stringify(remembered));
    assert.equal(w.steps.at(-1), "show", "My Cloud, as ever");
    assert.equal(w.remembered, null, "the next launch doesn't try it again");
  }
});

test("a server saved by hand that this app is signed in to reopens whether or not Cloud is home or anyone is signed in", async () => {
  for (const extra of [{}, { kind: "computer" }, { opens: { cloud: null } }]) {
    const w = launch({ remembered: { server: "env-1" }, servers: ["env-1"], ...extra });
    assert.equal(await w.run(), "remembered", JSON.stringify(extra));
    assert.deepEqual(w.steps, ["refresh", "server:env-1"]);
    assert.deepEqual(w.remembered, { server: "env-1" });
  }
});

test("a saved server that doesn't answer still waits when nobody is signed in", async () => {
  const w = launch({ remembered: { server: "env-9" }, opens: { cloud: null } });
  assert.equal(await w.run(), "home");
  assert.deepEqual(w.steps, ["refresh", "server:env-9", "show"]);
  assert.deepEqual(w.remembered, { server: "env-9" });
});

test("then This Mac, when My Cloud doesn't run either; neither when This Mac can't open, nor when this computer is home", async () => {
  const w = launch({ remembered: { profile: "gone" }, opens: { cloud: false } });
  assert.equal(await w.run(), "this-mac");
  assert.deepEqual(w.steps, ["refresh", "profile:gone", "profile:default"]);
  const none = launch({ remembered: { profile: "gone" }, opens: { cloud: false }, workspaces: [] });
  assert.equal(await none.run(), "cloud");
  assert.deepEqual(none.steps.at(-1), "show");
  const computer = launch({ remembered: { profile: "gone" }, kind: "computer", opens: { cloud: false } });
  assert.equal(await computer.run(), "cloud");
  assert.deepEqual(computer.steps, ["refresh", "profile:gone", "show"]);
  const noProfiles = launch({ remembered: { profile: "default" }, profiles: false });
  assert.equal(await noProfiles.run(), "cloud");
});

test("nobody signed in: home as ever, and the place stays remembered for when they're back", async () => {
  const w = launch({ remembered: { profile: "work" }, opens: { cloud: null } });
  assert.equal(await w.run(), "home");
  assert.deepEqual(w.steps, ["refresh", "show"]);
  assert.deepEqual(w.remembered, { profile: "work" });
});

test("a saved server that answers but would only ask the window to pair: home as worked out, and it stays remembered", async () => {
  for (const extra of [{}, { kind: "computer" }, { opens: { cloud: null } }, { opens: { cloud: false } }]) {
    const w = launch({ remembered: { server: "lan" }, declined: { lan: "sign-in" }, ...extra });
    assert.equal(await w.run(), "home", JSON.stringify(extra));
    assert.deepEqual(w.steps, ["refresh", "server:lan", "show"], "This computer (or My Cloud) as before, not the pairing page");
    assert.deepEqual(w.remembered, { server: "lan" }, "it opens again once this app is signed in there");
  }
});

test("a saved server that is this computer's own under another address: home as worked out, and it is forgotten", async () => {
  for (const extra of [{}, { kind: "computer" }, { opens: { cloud: null } }]) {
    const w = launch({ remembered: { server: "me" }, declined: { me: "own" }, ...extra });
    assert.equal(await w.run(), "home", JSON.stringify(extra));
    assert.deepEqual(w.steps, ["refresh", "server:me", "show"]);
    assert.equal(w.remembered, null, "never a place of its own");
  }
});

test("bots taken as home in a profile (one-home-stayed.mjs): that profile opens with nothing remembered, and signed out too", async () => {
  const none = launch({ kind: "computer", stayed: "default" });
  assert.equal(await none.run(), "remembered");
  assert.deepEqual(none.steps, ["refresh", "profile:default"]);
  const signedOut = launch({ kind: "computer", stayed: "default", remembered: { profile: "default" }, opens: { cloud: null } });
  assert.equal(await signedOut.run(), "remembered", "it needs no sign-in, as This Mac never does");
  assert.deepEqual(signedOut.steps, ["refresh", "profile:default"]);
  const elsewhere = launch({ kind: "computer", stayed: "default", remembered: { cloud: "c-b" } });
  assert.equal(await elsewhere.run(), "remembered", "another place remembered still opens");
  assert.deepEqual(elsewhere.steps, ["refresh", "show"]);
});

test("a workspace that opens at launch gets a window; one that can't open leaves the window to home", async () => {
  for (const [options, place] of [
    [{ kind: "computer", remembered: { profile: "work" }, opens: { cloud: false } }, "remembered"],
    [{ kind: "computer", stayed: "default" }, "remembered"],
    [{ remembered: { profile: "gone" }, opens: { cloud: false } }, "this-mac"],
  ]) {
    const w = launch(options);
    assert.equal(await w.run(), place, JSON.stringify(options));
    assert.equal(w.windows, 1, JSON.stringify(options));
  }
  const gone = launch({ remembered: { profile: "gone" } });
  assert.equal(await gone.run(), "cloud");
  assert.equal(gone.windows, 0);
  assert.equal(gone.steps.at(-1), "show");
});
