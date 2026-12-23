import assert from "node:assert/strict";
import test from "node:test";

import { MCP_SIGN_IN_KEY_CREDENTIAL, MCP_SIGN_IN_KEY_ENV, createMcpSignInKey } from "./mcp-sign-in-key.mjs";

const KEY = Buffer.alloc(32, 7).toString("base64");

/** Electron 43's safeStorage as the app's strict check sees it: `backend` "basic_text" is Linux without a keyring. */
function fakeSafeStorage({ available = true, backend = "gnome_libsecret", platform = "linux" } = {}) {
  return { available: async () => available && (platform !== "linux" || backend !== "basic_text") };
}

function setUp({ packaged = true, safeStorage = fakeSafeStorage(), unreadable = false, credentials = { boxToken: "boat_key" }, failSave = false } = {}) {
  let document = credentials;
  const logged = [];
  const env = { [MCP_SIGN_IN_KEY_ENV]: "inherited-from-shell", PATH: "/usr/bin" };
  let saves = 0;
  const key = createMcpSignInKey({
    packaged, available: safeStorage.available, unreadable: () => unreadable, read: () => document, log: (line) => logged.push(line), env, newKey: () => KEY,
    update: async (derive) => {
      saves += 1;
      if (failSave) throw new Error("The operating-system credential store is unavailable");
      document = derive({ ...document });
    },
  });
  return { key, env, logged, document: () => document, saves: () => saves };
}

test("a key in the shell's environment never reaches the server", () => {
  const { env } = setUp();
  assert.deepEqual(env, { PATH: "/usr/bin" });
});

test("a packaged app makes the key once, keeps it in the credential document and hands it to its server", async () => {
  const { key, document, saves } = setUp();
  await key.ensure();
  assert.deepEqual(document(), { boxToken: "boat_key", [MCP_SIGN_IN_KEY_CREDENTIAL]: KEY });
  assert.deepEqual(key.env(), { [MCP_SIGN_IN_KEY_ENV]: KEY });
  await key.ensure();
  assert.equal(saves(), 1);
});

test("an existing key is used as it is", async () => {
  const kept = Buffer.alloc(32, 9).toString("base64");
  const { key, saves } = setUp({ credentials: { [MCP_SIGN_IN_KEY_CREDENTIAL]: kept } });
  await key.ensure();
  assert.deepEqual(key.env(), { [MCP_SIGN_IN_KEY_ENV]: kept });
  assert.equal(saves(), 0);
});

test("from source, and where the system has no real encryption, there is no key: the server keeps its owner-only file", async () => {
  for (const options of [
    { packaged: false },
    { safeStorage: fakeSafeStorage({ backend: "basic_text" }) },
    { safeStorage: fakeSafeStorage({ available: false, platform: "darwin" }) },
  ]) {
    const { key, saves } = setUp(options);
    await key.ensure();
    assert.deepEqual(key.env(), {});
    assert.equal(saves(), 0);
  }
});

test("a credential document that could not be read, or a key that could not be saved, keeps nothing on disk; nothing secret is logged", async () => {
  const unread = setUp({ unreadable: true });
  await unread.key.ensure();
  assert.deepEqual(unread.key.env(), { [MCP_SIGN_IN_KEY_ENV]: "" });
  assert.equal(unread.saves(), 0);

  const failed = setUp({ failSave: true });
  await failed.key.ensure();
  assert.deepEqual(failed.key.env(), { [MCP_SIGN_IN_KEY_ENV]: "" });
  assert.equal(failed.logged.length, 1);
  assert.ok(!failed.logged[0].includes(KEY));
});
