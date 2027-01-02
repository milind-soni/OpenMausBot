"use strict";

// The production fetch in a real Electron, sending one code request through each proxy the test describes.

const { app, net, session } = require("electron");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-background-networking");

const [cases] = process.argv.slice(-1);

async function main() {
  const { createSystemNetworkFetch } = await import("../system-proxy.mjs");
  const warned = [];
  console.warn = (line) => warned.push(line);
  await app.whenReady();
  const chromium = session.defaultSession;
  // Chromium keeps its own verdict (-3) for a service named "localhost" and trusts the same certificate by address.
  chromium.setCertificateVerifyProc(({ hostname }, verdict) => verdict(hostname === "localhost" ? -3 : 0));
  const results = {};
  for (const { name, proxyRules, service, path = "/send-code", kept = false } of JSON.parse(cases)) {
    await chromium.cookies.set({ url: service, name: "window", value: "cookie-secret" });
    await chromium.setProxy({ proxyRules, proxyBypassRules: "<-loopback>" });
    await chromium.closeAllConnections();
    const fetch = createSystemNetworkFetch({ app, net });
    const send = () => fetch(`${service}${path}?${encodeURIComponent(name)}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(path === "/silent" ? 700 : 10_000),
      headers: { "content-type": "application/json", authorization: "Bearer token-secret" }, body: '{"email":"person@example.test"}',
    }).then((response) => response.status, (error) => (error.name === "Error" ? error.message : error.name));
    if (kept) await (await fetch(`${service}/kept`)).text();
    warned.length = 0;
    results[name] = { outcome: await send(), ...(kept ? { next: await send() } : {}), warned: [...warned] };
  }
  process.stdout.write(`${JSON.stringify(results)}\n`);
}

main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
