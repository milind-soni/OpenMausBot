import { describe, expect, it } from "vitest";

import {
  bareAddress,
  inTailscaleRange,
  isNodeName,
  isTailnetHost,
  isTailnetName,
  onTailnet,
  parseTailscaleProfiles,
  pickAvailableServePort,
  readTailscaleNetworkJson,
  readTailscaleStatusJson,
  sameTailnet,
  servePortTaken,
  tailnetHosts,
  tailnetInterfaceAddresses,
  tailnetOrigin,
  tailnetSuffix,
} from "./tailnet.mjs";

/** The shape `tailscale status --json` prints (Tailscale 1.7x), trimmed to what is read. */
const status = (overrides = {}, self = {}) => JSON.stringify({
  BackendState: "Running",
  MagicDNSSuffix: "tail1234.ts.net",
  CertDomains: ["macmini.tail1234.ts.net"],
  Self: { DNSName: "macmini.tail1234.ts.net.", TailscaleIPs: ["fd7a:115c:a1e0::1234:abcd", "100.101.102.103"], ...self },
  ...overrides,
});

const v4 = (address) => ({ address, family: "IPv4", internal: false });
const v6 = (address) => ({ address, family: "IPv6", internal: false });

describe("reading tailscale status --json", () => {
  it("finds the MagicDNS name, the tailnet addresses (IPv4 first) and whether HTTPS certificates are on", () => {
    expect(readTailscaleStatusJson(status())).toEqual({
      state: "ready", name: "macmini.tail1234.ts.net", addresses: ["100.101.102.103", "fd7a:115c:a1e0::1234:abcd"], https: true,
    });
  });

  it("reads HTTPS from the https capability when CertDomains is absent, and off when neither says so", () => {
    expect(readTailscaleStatusJson(status({ CertDomains: null }, { CapMap: { https: null, "funnel": null } }))?.https).toBe(true);
    expect(readTailscaleStatusJson(status({ CertDomains: [] }))?.https).toBe(false);
  });

  it("names each state the row explains", () => {
    expect(readTailscaleStatusJson(status({ BackendState: "NeedsLogin" }))?.state).toBe("signed-out");
    expect(readTailscaleStatusJson(status({ BackendState: "Stopped" }))?.state).toBe("not-running");
    expect(readTailscaleStatusJson(status({ BackendState: "NeedsMachineAuth" }))?.state).toBe("needs-approval");
  });

  it("keeps a Headscale tailnet's own name, and drops a name that is no host name and addresses outside Tailscale's ranges", () => {
    const read = readTailscaleStatusJson(status({ MagicDNSSuffix: "example.internal", CertDomains: null }, { DNSName: "macmini.example.internal.", TailscaleIPs: ["192.168.1.20", "100.64.0.7"] }));
    expect(read?.name).toBe("macmini.example.internal");
    expect(read?.addresses).toEqual(["100.64.0.7"]);
    for (const DNSName of ["macmini.", "100.64.0.7.", "mac mini.example.internal.", "-mac.example.internal.", ""]) expect(readTailscaleStatusJson(status({}, { DNSName }))?.name).toBeNull();
  });

  it("is null for the GUI's startup text and for anything not an object", () => {
    for (const text of ["", "Tailscale started", "[]", "null", "{"]) expect(readTailscaleStatusJson(text)).toBeNull();
  });

  it("reads current tailnet identity and online-first peers for multi-tailnet discovery", () => {
    const network = readTailscaleNetworkJson(status({
      CurrentTailnet: { Name: "acme.org", MagicDNSSuffix: "tail9999.ts.net" },
      Peer: {
        "nodekey:offline": { ID: "p1", HostName: "alpha-box", DNSName: "alpha-box.tail9999.ts.net.", TailscaleIPs: ["100.64.0.10"], OS: "linux", Online: false, Active: false },
        "nodekey:online": { ID: "p2", HostName: "studio-mac", DNSName: "Studio-Mac.tail9999.ts.net.", TailscaleIPs: ["fd7a:115c:a1e0::2", "100.64.0.20", "192.168.1.5"], OS: "macOS", Online: true, Active: true },
        "nodekey:invalid": { ID: "p3", HostName: "ghost", DNSName: "", TailscaleIPs: ["192.168.1.99"], Online: true },
      },
    }));
    expect(network?.tailnet).toEqual({ name: "acme.org", magicDnsSuffix: "tail9999.ts.net" });
    expect(network?.peers).toEqual([
      { id: "p2", hostName: "studio-mac", dnsName: "studio-mac.tail9999.ts.net", tailnet: "tail9999.ts.net", addresses: ["100.64.0.20", "fd7a:115c:a1e0::2"], os: "macos", online: true, active: true },
      { id: "p1", hostName: "alpha-box", dnsName: "alpha-box.tail9999.ts.net", tailnet: "tail9999.ts.net", addresses: ["100.64.0.10"], os: "linux", online: false, active: false },
    ]);
  });

  it("parses tailscale switch --list profiles and marks the active tailnet", () => {
    const output = [
      "ID    Tailnet              Account",
      "1a2b  personal.gmail.com   alice@gmail.com*",
      "3c4d  acme.com             alice@acme.com",
    ].join("\n");
    expect(parseTailscaleProfiles(output)).toEqual([
      { id: "1a2b", tailnet: "personal.gmail.com", account: "alice@gmail.com", active: true },
      { id: "3c4d", tailnet: "acme.com", account: "alice@acme.com", active: false },
    ]);
  });
});

describe("Tailscale's interface and ranges", () => {
  it("lists addresses only on Tailscale's own interface, never a bare 100.64/10 address on another one", () => {
    const interfaces = {
      en0: [v4("192.168.1.20")],
      utun4: [v4("100.101.102.103"), v6("fd7a:115c:a1e0::1234:abcd"), v6("fe80::1%utun4")],
      utun2: [v4("100.96.0.5")],
      tailscale0: [v4("100.70.0.9")],
    };
    expect(tailnetInterfaceAddresses(interfaces)).toEqual(["100.101.102.103", "100.70.0.9", "fd7a:115c:a1e0::1234:abcd"]);
    expect(onTailnet({ en0: [v4("192.168.1.20")], utun2: [v4("100.96.0.5")] })).toBe(false);
  });

  it("knows Tailscale's ranges, MagicDNS names, and tailnet suffix comparisons", () => {
    expect(inTailscaleRange("100.64.0.1")).toBe(true);
    expect(inTailscaleRange("::ffff:100.127.255.254")).toBe(true);
    expect(inTailscaleRange("100.128.0.1")).toBe(false);
    expect(inTailscaleRange("[fd7a:115c:a1e0::1]")).toBe(true);
    expect(inTailscaleRange("fd00::1")).toBe(false);
    expect(isTailnetName("MacMini.tail1234.ts.net.")).toBe(true);
    expect(isNodeName("mini.example.internal.")).toBe(true);
    for (const host of ["ts.net", "evil.ts.net.example.com", "a..ts.net", "-x.ts.net", "macmini.local"]) expect(isTailnetName(host)).toBe(false);
    expect(isTailnetHost("100.101.102.103")).toBe(true);
    expect(isTailnetHost("192.168.1.20")).toBe(false);
    expect(bareAddress("::ffff:100.101.102.103")).toBe("100.101.102.103");
    expect(tailnetSuffix("MacMini.tail1234.ts.net.")).toBe("tail1234.ts.net");
    expect(sameTailnet("box.tail1234.ts.net", "tail1234.ts.net")).toBe(true);
    expect(sameTailnet("box.tail1234.ts.net", "other.tail5678.ts.net")).toBe(false);
  });
});

describe("what a share answers to", () => {
  it("builds the address another computer opens", () => {
    expect(tailnetOrigin("macmini.tail1234.ts.net", 8799)).toBe("http://macmini.tail1234.ts.net:8799");
    expect(tailnetOrigin("macmini.tail1234.ts.net", 443, true)).toBe("https://macmini.tail1234.ts.net");
    expect(tailnetOrigin("macmini.tail1234.ts.net", 8443, true)).toBe("https://macmini.tail1234.ts.net:8443");
  });

  it("accepts exactly the name and the bound addresses with their port, and supports Headscale only when opted in", () => {
    const hosts = tailnetHosts({ name: "macmini.tail1234.ts.net", addresses: ["100.101.102.103", "fd7a:115c:a1e0::1"], port: 8799 });
    expect([...hosts].sort()).toEqual(["100.101.102.103:8799", "[fd7a:115c:a1e0::1]:8799", "macmini.tail1234.ts.net:8799"]);
    expect(tailnetHosts({ name: "evil.example.com", addresses: [], port: 8799 }).size).toBe(0);
    expect([...tailnetHosts({ name: "mini.example.internal", addresses: [], port: 8799, allowCustomDomain: true })]).toEqual(["mini.example.internal:8799"]);
  });

  it("picks the first free tailscale serve HTTPS port and treats unreadable status as taken", () => {
    expect(servePortTaken('{"TCP":{"443":{"HTTPS":true}}}', 443)).toBe(true);
    expect(servePortTaken('{"TCP":{"443":{"HTTPS":true}}}', 8443)).toBe(false);
    expect(pickAvailableServePort("{}")).toBe(443);
    expect(pickAvailableServePort('{"TCP":{"443":{"HTTPS":true}}}')).toBe(8443);
    expect(pickAvailableServePort('{"TCP":{"443":{},"8443":{}}}')).toBe(10000);
    expect(pickAvailableServePort('{"TCP":{"443":{},"8443":{},"10000":{}}}')).toBeNull();
    expect(pickAvailableServePort("not-json")).toBeNull();
  });
});
