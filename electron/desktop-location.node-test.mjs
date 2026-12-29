import test from "node:test";
import assert from "node:assert/strict";
import { readDesktopLocation } from "./desktop-location.mjs";

function fixture(response) {
  const page = new URL("./location.html", import.meta.url).href;
  let views = 0, closed = false, current = true, check, request;
  const contents = {
    session: {
      setPermissionCheckHandler(fn) { check = fn; },
      setPermissionRequestHandler(fn) { request = fn; },
    },
    getURL: () => page,
    loadURL: async url => assert.equal(url, page),
    close: () => { closed = true; },
    executeJavaScript: async () => {
      const details = { isMainFrame: true, requestingUrl: page };
      assert.equal(check(contents, "geolocation", "file://", details), true);
      assert.equal(check({}, "geolocation", "file://", details), false);
      assert.equal(check(contents, "camera", "file://", details), false);
      assert.equal(check(contents, "geolocation", "https://example.org", details), false);
      request(contents, "geolocation", granted => assert.equal(granted, false), { ...details, isMainFrame: false });
      request(contents, "geolocation", granted => assert.equal(granted, true), details);
      return { latitude: 0, longitude: 0, accuracy: 5 };
    },
  };
  return {
    deps: {
      current: () => current, t: key => key,
      ask: async options => {
        assert.equal(options.defaultId, options.cancelId);
        return { response };
      },
      createView: () => { views++; return { webContents: contents }; },
    },
    revoke: () => { current = false; },
    state: () => ({ views, closed }),
  };
}

test("denial or a server switch creates no location view", async () => {
  for (const choice of [0, 1]) {
    const h = fixture(choice);
    const reading = readDesktopLocation("Helper", h.deps);
    if (choice === 1) h.revoke();
    assert.equal(await reading, null);
    assert.equal(h.state().views, 0);
  }
});

test("one approval grants only the isolated location page and closes it", async () => {
  const h = fixture(1);
  assert.equal((await readDesktopLocation("Helper", h.deps)).accuracy, 5);
  assert.deepEqual(h.state(), { views: 1, closed: true });
});
