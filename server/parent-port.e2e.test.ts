// The real server, started as the desktop app starts it, behind a parent port that delivers as Electron's does: what the
// app posted while the server was starting is handed over once, to the listeners attached by then
// (server/testing/desktop-parent.mjs). The app's owner capability is such a message, and its own window is turned away
// to the pairing screen if the server never hears it.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";

const owner = randomBytes(32).toString("base64url");
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner });
}, 90_000);
afterAll(async () => {
  await fixture?.close();
});

it("hears the owner capability the app posted before the server's own receiver was attached", async () => {
  const bots = (headers: Record<string, string>) => fetch(`${fixture.info.url}/api/bots?messages=0`, { headers });
  // Posted once, as the server starts; never sent again here, so only its arrival lets the app's own window in.
  await expect.poll(async () => (await bots({ "x-openmausbot-desktop-owner": owner })).status, { timeout: 20_000 }).toBe(200);
  expect((await bots({})).status).toBe(401);
  expect((await bots({ "x-openmausbot-desktop-owner": randomBytes(32).toString("base64url") })).status).toBe(401);
}, 60_000);
