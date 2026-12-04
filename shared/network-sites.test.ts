import { expect, it } from "vitest";

import { parseNetworkSite, siteMatches } from "./network-sites.ts";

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
