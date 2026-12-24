import assert from "node:assert/strict";
import test from "node:test";
import { desktopPrivacy } from "./desktop-privacy.mjs";
import { analyticsSilenced, createLaunchAnalytics, launchAnalyticsVerdict } from "./launch-analytics.mjs";

const ON = { packaged: true, env: {}, onboarded: true };

function launch({ choice = null, onboarded = true, usageData = true, lastVersion = null, version = "0.1.170", packaged = true, env = {}, platform = "darwin", install = () => "install-id" } = {}) {
  const sent = [];
  let clock = 1_000, answer = choice, passed = onboarded, shared = usageData;
  const analytics = createLaunchAnalytics({
    fetch: async (url, init) => { sent.push({ url, init, body: JSON.parse(init.body) }); return { ok: true }; },
    choice: () => answer, privacy: () => ({ usageData: shared, onboarded: passed }), installId: install, lastVersion, version, platform, packaged, env, now: () => clock, id: "launch-id",
  });
  return { analytics, sent, tick: (ms) => { clock += ms; }, choose: (value) => { answer = value; }, onboard: () => { passed = true; }, share: (value) => { shared = value; } };
}

test("each stage of one launch is sent once, under the install's id, marked as launch telemetry, with no person profile", () => {
  const { analytics, sent, tick } = launch();
  analytics.stage("started", { hidden: false });
  tick(1_500);
  analytics.stage("server_spawned");
  analytics.stage("server_spawned");
  tick(2_000);
  analytics.stage("server_ready");
  analytics.stage("window_shown", { reason: "painted" });
  assert.deepEqual(sent.map(({ body }) => body.properties.stage), ["started", "server_spawned", "server_ready", "window_shown"]);
  assert.equal(sent[0].url, "https://us.i.posthog.com/i/v0/e/");
  const [first, , ready, shown] = sent.map(({ body }) => body);
  assert.equal(first.event, "desktop_launch");
  assert.deepEqual(sent.map(({ body }) => body.distinct_id), Array(4).fill("install-id"), "a launch is no user of its own");
  assert.deepEqual(first.properties, {
    stage: "started", ms: 0, first_launch: true, updated: false, hidden: false, telemetry: "launch", launch_id: "launch-id",
    app_version: "0.1.170", platform: "desktop", surface: "main", $os: "Mac OS X", $process_person_profile: false,
  });
  assert.equal(ready.properties.ms, 3_500);
  assert.equal(shown.properties.reason, "painted");
});

test("a failed server says why in a word from its list, and a main-window crash counts while other pages do not", () => {
  const { analytics, sent } = launch({ lastVersion: "0.1.169" });
  analytics.serverFailed("timeout");
  analytics.stage("server_failed");
  analytics.crashed({ kind: "renderer", surface: "auxiliary", reason: "crashed" });
  analytics.crashed({ kind: "renderer", surface: "main-window", reason: "clean-exit" });
  analytics.crashed({ kind: "child", reason: "oom" });
  analytics.crashed({ kind: "renderer", surface: "main-window", reason: "/Users/ada/secret" });
  assert.deepEqual(sent.map(({ body }) => [body.properties.stage, body.properties.reason]), [["server_failed", "timeout"], ["page_crashed", "other"]]);
  assert.equal(sent[0].body.properties.first_launch, false);
  assert.equal(sent[0].body.properties.updated, true);
  analytics.stage("not-a-stage");
  assert.equal(sent.length, 2);
});

test("nothing is sent with the switch off, in development, under the smoke tests, in CI, or with usage data off in the workspace or its environment", () => {
  for (const options of [{ choice: false }, { packaged: false }, { env: { OMB_SMOKE_TEST: "1" } }, { env: { CI: "true" } }, { usageData: false }, { choice: true, env: { DO_NOT_TRACK: "1" } }, { choice: true, env: { OMB_TELEMETRY: "0" } }]) {
    const { analytics, sent } = launch(options);
    analytics.stage("started");
    analytics.stage("server_failed");
    assert.equal(sent.length, 0, JSON.stringify(options));
  }
});

test("a launch that may not send asks for no install id, so none is made; and with none to send under, nothing is sent", () => {
  for (const options of [{ choice: false }, { packaged: false }, { env: { CI: "true" } }, { lastVersion: "0.1.112" }]) {
    let asked = 0;
    const { analytics, sent } = launch({ ...options, install: () => { asked++; return "install-id"; } });
    analytics.stage("started");
    assert.equal(analytics.installId(), null, JSON.stringify(options));
    assert.deepEqual([asked, sent.length], [0, 0], JSON.stringify(options));
  }
  const none = launch({ install: () => null });
  none.analytics.stage("started");
  assert.equal(none.sent.length, 0);
  assert.equal(launch().analytics.installId(), "install-id");
});

test("a development build, a smoke test and CI are silenced; the packaged app on a person's computer is not", () => {
  assert.equal(analyticsSilenced({ packaged: true, env: {} }), false);
  assert.equal(analyticsSilenced({ packaged: false, env: {} }), true);
  assert.equal(analyticsSilenced({ packaged: true, env: { OMB_SMOKE_TEST: "1" } }), true);
  assert.equal(analyticsSilenced({ packaged: true, env: { CI: "true" } }), true);
});

test("with no choice kept, an onboarded install sends only on a first launch or one after a version that kept page opt-outs", () => {
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: true, firstLaunch: false, lastVersion: "0.1.1" }), "send");
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: false, firstLaunch: true, lastVersion: null }), "drop");
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: null, firstLaunch: true, lastVersion: null }), "send");
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: null, firstLaunch: false, lastVersion: "0.1.113" }), "send");
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: null, firstLaunch: false, lastVersion: "0.2.0" }), "send");
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: null, firstLaunch: false, lastVersion: "0.1.112" }), "drop");
  assert.equal(launchAnalyticsVerdict({ ...ON, choice: null, firstLaunch: false, lastVersion: "garbage" }), "drop");
  assert.equal(launchAnalyticsVerdict({ ...ON, onboarded: false, choice: null, firstLaunch: true, lastVersion: null }), "hold", "the welcome asks first");
  assert.equal(launchAnalyticsVerdict({ ...ON, onboarded: false, choice: null, firstLaunch: false, lastVersion: "0.2.0" }), "hold", "a second launch before the answer too");
  assert.equal(launchAnalyticsVerdict({ ...ON, onboarded: false, choice: true, firstLaunch: true, lastVersion: null }), "send");
});

test("before the welcome's answer the stages wait in memory; left on they go with their own times, turned off they are dropped", () => {
  const kept = launch({ onboarded: false });
  kept.analytics.stage("started", { hidden: false });
  kept.tick(2_000);
  kept.analytics.stage("server_ready");
  kept.analytics.settled();
  assert.equal(kept.sent.length, 0, "nothing goes while the question is open");
  assert.equal(kept.analytics.installId(), null, "and no id is made");
  kept.tick(60_000);
  kept.choose(true);
  kept.analytics.settled();
  assert.deepEqual(kept.sent.map(({ body }) => [body.properties.stage, body.properties.ms, body.timestamp]),
    [["started", 0, new Date(1_000).toISOString()], ["server_ready", 2_000, new Date(3_000).toISOString()]]);
  kept.analytics.stage("window_shown", { reason: "painted" });
  assert.equal(kept.sent.length, 3, "after the answer a stage goes at once");

  const dropped = launch({ onboarded: false });
  dropped.analytics.stage("started");
  dropped.choose(false);
  dropped.analytics.settled();
  dropped.choose(true);
  dropped.analytics.settled();
  assert.equal(dropped.sent.length, 0, "turned off, what waited is gone for good");

  const passed = launch({ onboarded: false, lastVersion: "0.2.0" });
  passed.analytics.stage("started");
  passed.onboard();
  passed.analytics.settled();
  assert.equal(passed.sent.length, 1, "a welcome that finished without the question counts as left on");
});

test("a send that throws or rejects never reaches the launch", async () => {
  for (const fetch of [() => { throw new Error("offline"); }, async () => { throw new Error("offline"); }]) {
    const analytics = createLaunchAnalytics({ fetch, choice: () => true, installId: () => "install-id", lastVersion: null, version: "1.0.0", platform: "win32", packaged: true, env: {} });
    assert.doesNotThrow(() => analytics.stage("started"));
  }
  await new Promise((resolve) => setImmediate(resolve));
});

test("Off the grid, from the workspace or OMB_OFF_THE_GRID=1, drops every launch stage, a kept choice or not", () => {
  for (const [config, env] of [[{ privacy: { offTheGrid: true } }, {}], [{}, { OMB_OFF_THE_GRID: "1" }]]) {
    const privacy = desktopPrivacy(() => ({ onboarding: { completedAt: "2026-12-01" }, ...config }), env);
    assert.equal(privacy.usageData, false);
    assert.equal(launchAnalyticsVerdict({ ...ON, choice: true, usageData: privacy.usageData, firstLaunch: false, lastVersion: "0.2.0", env }), "drop");
  }
  assert.equal(desktopPrivacy(() => ({ privacy: { offTheGrid: false } }), {}).usageData, true, "off again, the detailed choice is back");
});
