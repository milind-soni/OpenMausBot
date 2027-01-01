"use strict";

// The production fetch in a real Electron whose system proxy (its environment, as Chromium reads it on Linux) is the test's.

const { app, net, session } = require("electron");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-background-networking");

const [loopback] = process.argv.slice(-1);
const failure = (error) => error?.name ?? "error";

async function main() {
  const { createSystemNetworkFetch } = await import("../system-proxy.mjs");
  const fetch = createSystemNetworkFetch({ app, net });
  const result = {};
  result.remote = await fetch("http://cloud.example.test/").then((response) => response.text(), failure);
  result.again = await fetch("http://cloud.example.test/").then((response) => response.text(), failure);
  result.cookiesKept = (await session.defaultSession.cookies.get({})).length;
  result.loopback = await fetch(`${loopback}/plain`).then((response) => response.text(), failure);
  result.redirect = await fetch(`${loopback}/redirect`, { redirect: "error" }).then(() => "followed", () => "refused");
  const stalled = await fetch(`${loopback}/stalled`, { signal: AbortSignal.timeout(500) });
  result.stalledBody = await stalled.text().then(() => "ended", () => "gave up");
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
