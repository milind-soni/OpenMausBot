import { expect, it } from "vitest";

import { networkHost, parseNetworkSite, siteMatches } from "./network-sites.ts";

it("reads a name, a wildcard name, an address or a range with a port, and nothing else", () => {
  expect(parseNetworkSite(" SnipeIT.Corp:443 ")).toEqual({ host: "snipeit.corp", port: 443 });
  expect(parseNetworkSite("*.corp.local:8080")).toEqual({ host: "*.corp.local", port: 8080 });
  expect(parseNetworkSite("10.1.2.3:389")).toEqual({ host: "10.1.2.3", port: 389 });
  expect(parseNetworkSite("10.1.2.0/24:443")).toEqual({ host: "10.1.2.0/24", port: 443 });
  for (const bad of ["snipeit.corp", "snipeit.corp:0", "snipeit.corp:70000", "10.1.2.0/4:443", "999.1.1.1:80", "http://snipeit.corp:443", "a b:80", "*:80", "1.2.3:80"]) {
    expect(parseNetworkSite(bad), bad).toBeNull();
  }
});

it("matches the same port only, a name exactly or under its wildcard, and an address in its range; a name never matches a range", () => {
  const site = (raw: string) => parseNetworkSite(raw)!;
  expect(siteMatches(site("snipeit.corp:443"), { host: "SnipeIT.corp.", port: 443 })).toBe(true);
  expect(siteMatches(site("snipeit.corp:443"), { host: "snipeit.corp", port: 80 })).toBe(false);
  expect(siteMatches(site("snipeit.corp:443"), { host: "evil-snipeit.corp", port: 443 })).toBe(false);
  expect(siteMatches(site("*.corp.local:443"), { host: "help.corp.local", port: 443 })).toBe(true);
  expect(siteMatches(site("*.corp.local:443"), { host: "corp.local", port: 443 })).toBe(false);
  expect(siteMatches(site("*.corp.local:443"), { host: "x.notcorp.local", port: 443 })).toBe(false);
  expect(siteMatches(site("10.1.2.0/24:443"), { host: "10.1.2.200", port: 443 })).toBe(true);
  expect(siteMatches(site("10.1.2.0/24:443"), { host: "10.1.3.1", port: 443 })).toBe(false);
  expect(siteMatches(site("10.1.2.0/24:443"), { host: "intranet.corp", port: 443 })).toBe(false);
});

it("takes an address only in its plain dotted-quad form: a resolver reads a leading zero as octal and 0x as hex", () => {
  for (const bad of ["10.10.010.0/24:80", "010.10.10.5:80", "10.10.10.05:80", "0x0a.10.10.5:80", "*.0x0a.10:80", "10.1.2.0/08:443", "167772165:80", "0x0a:80"]) {
    expect(parseNetworkSite(bad), bad).toBeNull();
  }
  expect(parseNetworkSite("0x0a.corp:80"), "a name that only starts like a number").toEqual({ host: "0x0a.corp", port: 80 });
  expect(parseNetworkSite("10.0.0.0/8:80")).toEqual({ host: "10.0.0.0/8", port: 80 });
  expect(parseNetworkSite("0.0.0.0/8:80")).toEqual({ host: "0.0.0.0/8", port: 80 });
});

it("matches nothing for a host written like a number any other way, whatever the site, and drops one trailing dot", () => {
  const sites = ["10.10.10.0/24:80", "127.0.10.0/24:80", "10.10.10.5:80", "*.corp:80"].map((raw) => parseNetworkSite(raw)!);
  for (const host of ["10.10.010.5", "127.0.010.1", "010.10.10.5", "0x0a.10.10.5", "10.10.10.05", "0xa0a0a05", "168430085", "10.10.2565", "10.10.10.5..", "10.10.10.5 x"]) {
    expect(sites.some((site) => siteMatches(site, { host, port: 80 })), host).toBe(false);
    expect(networkHost(host), host).toBeNull();
  }
  expect(networkHost("10.10.10.5.")).toEqual({ host: "10.10.10.5", address: true });
  expect(networkHost("SnipeIT.corp.")).toEqual({ host: "snipeit.corp", address: false });
  expect(networkHost("::1")).toBeNull();
  for (const host of ["10.10.10.5", "10.10.10.5.", "10.10.10.200", "127.0.10.1", "0.0.0.0"]) {
    expect(sites.some((site) => siteMatches(site, { host, port: 80 })), host).toBe(host !== "0.0.0.0");
  }
  expect(siteMatches(sites[3]!, { host: "help.corp.", port: 80 })).toBe(true);
});
