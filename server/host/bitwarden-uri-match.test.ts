import { describe, expect, it } from "vitest";

import {
  BITWARDEN_DEFAULT_URI_MATCH, BITWARDEN_REGEX_INPUT_MAX, BITWARDEN_REGEX_PATTERN_MAX, BITWARDEN_REGEX_TIMEOUT_MS, BITWARDEN_URI_MATCH,
  bitwardenItemMatches, bitwardenLoginDisposition, bitwardenLoginPlaces, bitwardenUriMatches, bitwardenUriRules, boundedRegexTest, type BitwardenUriRule,
} from "./bitwarden-uri-match.ts";

const rule = (uri: string, match: number | null = null): BitwardenUriRule => ({ uri, match });

describe("Bitwarden URI match detection", () => {
  it("uses base domain for Default and for Base domain", () => {
    expect(BITWARDEN_DEFAULT_URI_MATCH).toBe(BITWARDEN_URI_MATCH.baseDomain);
    for (const match of [null, BITWARDEN_URI_MATCH.baseDomain]) {
      const saved = rule("https://example.com/login", match);
      for (const page of ["https://example.com/login", "http://example.com/other", "https://accounts.example.com/app", "https://EXAMPLE.com/"]) {
        expect(bitwardenUriMatches(saved, page), page).toBe(true);
      }
      for (const page of ["https://example.com.evil.test/login", "https://example.net", "https://notexample.com"]) {
        expect(bitwardenUriMatches(saved, page), page).toBe(false);
      }
    }
    expect(bitwardenUriMatches(rule("https://example.co.uk"), "https://www.example.co.uk/home")).toBe(true);
    expect(bitwardenUriMatches(rule("https://example.co.uk"), "https://example.com")).toBe(false);
    expect(bitwardenUriMatches(rule("https://alice.github.io/login"), "https://alice.github.io/other")).toBe(true);
    expect(bitwardenUriMatches(rule("https://alice.github.io/login"), "https://bob.github.io/login")).toBe(false);
    expect(bitwardenUriMatches(rule("example.com/login"), "https://www.example.com/x"), "no scheme is http, and the domain still matches").toBe(true);
    expect(bitwardenUriMatches(rule("https://localhost/login"), "http://localhost/other"), "localhost is its own site, as before").toBe(true);
  });

  it("fills localhost, IP addresses and hosts with a port by default, as saved logins always have", () => {
    for (const match of [null, BITWARDEN_URI_MATCH.baseDomain]) {
      const local = rule("http://localhost:3000/login", match);
      expect(bitwardenUriMatches(local, "http://localhost:3000/login")).toBe(true);
      expect(bitwardenUriMatches(local, "http://localhost:8080/other"), "the port is not part of the site").toBe(true);
      expect(bitwardenUriMatches(local, "http://localhost/")).toBe(true);
      expect(bitwardenUriMatches(local, "http://127.0.0.1:3000/login")).toBe(false);

      const loopback = rule("http://127.0.0.1:5173/", match);
      expect(bitwardenUriMatches(loopback, "http://127.0.0.1:5173/app")).toBe(true);
      expect(bitwardenUriMatches(loopback, "http://127.0.0.1/")).toBe(true);
      expect(bitwardenUriMatches(loopback, "http://127.0.0.2:5173/")).toBe(false);
      expect(bitwardenUriMatches(loopback, "http://localhost:5173/")).toBe(false);

      const lan = rule("https://192.168.1.10:8443/admin", match);
      expect(bitwardenUriMatches(lan, "https://192.168.1.10:8443/admin")).toBe(true);
      expect(bitwardenUriMatches(lan, "https://192.168.1.10/other")).toBe(true);
      expect(bitwardenUriMatches(lan, "https://192.168.1.11:8443/admin")).toBe(false);
      expect(bitwardenUriMatches(rule("192.168.1.10:8080", match), "https://192.168.1.10/"), "a bare IP and port").toBe(true);

      const ported = rule("https://example.com:8443/login", match);
      expect(bitwardenUriMatches(ported, "https://example.com/other")).toBe(true);
      expect(bitwardenUriMatches(ported, "https://app.example.com:9000/")).toBe(true);
      expect(bitwardenUriMatches(ported, "https://example.net:8443/login")).toBe(false);

      expect(bitwardenUriMatches(rule("http://[::1]:3000/", match), "http://[::1]:4000/")).toBe(true);
    }
  });

  it("places and lists localhost, IP and port logins the way saved logins always were", () => {
    const rules = bitwardenUriRules([
      { uri: "http://localhost:3000/login" }, { uri: "https://192.168.1.10:8443/" }, { uri: "https://example.com:8443/" }, { uri: "https://app.example.com/" },
    ]);
    expect(bitwardenLoginDisposition(rules)).toBe("login");
    expect(bitwardenLoginPlaces(rules)).toEqual([
      { site: "localhost", hosts: ["localhost"], exactHost: false },
      { site: "192.168.1.10", hosts: ["192.168.1.10"], exactHost: false },
      { site: "example.com", hosts: ["example.com", "app.example.com"], exactHost: false },
    ]);
    // A bare name with a port reads as a scheme, and a single-label host is not a website: these stay secrets, as before.
    expect(bitwardenLoginDisposition(bitwardenUriRules([{ uri: "localhost:3000" }]))).toBe("unplaced");
    expect(bitwardenLoginDisposition(bitwardenUriRules([{ uri: "http://nas:5000/" }]))).toBe("unplaced");
  });

  it("follows an explicit default other than base domain", () => {
    const saved = rule("https://example.com/login");
    expect(bitwardenUriMatches(saved, "https://accounts.example.com/app", BITWARDEN_URI_MATCH.host)).toBe(false);
    expect(bitwardenUriMatches(saved, "https://example.com/anywhere", BITWARDEN_URI_MATCH.host)).toBe(true);
    expect(bitwardenUriMatches(saved, "https://example.com:8443/anywhere", BITWARDEN_URI_MATCH.host)).toBe(false);
  });

  it("matches host mode on hostname and port", () => {
    const saved = rule("https://sub.domain.com:4000/page.html", BITWARDEN_URI_MATCH.host);
    for (const page of ["https://sub.domain.com:4000/page.html", "http://sub.domain.com:4000/other", "https://SUB.domain.com:4000/"]) {
      expect(bitwardenUriMatches(saved, page), page).toBe(true);
    }
    for (const page of ["https://sub.domain.com/page.html", "https://sub.domain.com:5000/page.html", "https://domain.com", "https://sub2.sub.domain.com:4000/"]) {
      expect(bitwardenUriMatches(saved, page), page).toBe(false);
    }
    expect(bitwardenUriMatches(rule("https://example.com:443/a", BITWARDEN_URI_MATCH.host), "https://example.com/b"), "the default port is the same host").toBe(true);
    expect(bitwardenUriMatches(rule("https://localhost/login", BITWARDEN_URI_MATCH.host), "http://localhost/other")).toBe(true);
  });

  it("matches starts-with on the raw URL and not a shorter or retargeted one", () => {
    const saved = rule("https://sub.domain.com/path/", BITWARDEN_URI_MATCH.startsWith);
    expect(bitwardenUriMatches(saved, "https://sub.domain.com/path/")).toBe(true);
    expect(bitwardenUriMatches(saved, "https://sub.domain.com/path/page.html")).toBe(true);
    for (const page of ["https://sub.domain.com", "https://sub.domain.com:4000/path/page.html", "https://sub.domain.com/path", "https://sub.domain.com/Path/"]) {
      expect(bitwardenUriMatches(saved, page), page).toBe(false);
    }
  });

  it("matches exact only for the same URL", () => {
    const saved = rule("https://www.example.com/page.html", BITWARDEN_URI_MATCH.exact);
    expect(bitwardenUriMatches(saved, "https://www.example.com/page.html")).toBe(true);
    for (const page of ["http://www.example.com/page.html", "https://www.example.com/page.html?query=123", "https://www.example.com", "https://www.example.com/page.html/"]) {
      expect(bitwardenUriMatches(saved, page), page).toBe(false);
    }
    expect(bitwardenUriMatches(saved, "https://www.Example.com/page.html"), "exact is case sensitive").toBe(false);
  });

  it("matches a regular expression case-insensitively, and an invalid pattern matches nothing", () => {
    const saved = rule(String.raw`^https://example\.com/login$`, BITWARDEN_URI_MATCH.regularExpression);
    expect(bitwardenUriMatches(saved, "https://example.com/login")).toBe(true);
    expect(bitwardenUriMatches(saved, "https://EXAMPLE.com/login")).toBe(true);
    expect(bitwardenUriMatches(saved, "https://example.com/other")).toBe(false);
    expect(bitwardenUriMatches(saved, "https://example.com/login?x=1")).toBe(false);
    expect(() => bitwardenUriMatches(rule("(", BITWARDEN_URI_MATCH.regularExpression), "https://example.com")).not.toThrow();
    expect(bitwardenUriMatches(rule("(", BITWARDEN_URI_MATCH.regularExpression), "https://example.com")).toBe(false);
    expect(bitwardenUriMatches(rule("(", 99), "https://example.com"), "an unknown mode fails closed").toBe(false);
  });

  it("never matches a URI marked never", () => {
    expect(bitwardenUriMatches(rule("https://example.com/login", BITWARDEN_URI_MATCH.never), "https://example.com/login")).toBe(false);
    expect(bitwardenUriMatches(rule("https://example.com", BITWARDEN_URI_MATCH.never), "https://example.com")).toBe(false);
  });

  it("lets one matching URI qualify an item, and an invalid or never URI does not hide it", () => {
    const uris = [
      rule("https://example.com", BITWARDEN_URI_MATCH.never),
      rule("(", BITWARDEN_URI_MATCH.regularExpression),
      rule("https://other.test/only", BITWARDEN_URI_MATCH.exact),
    ];
    expect(bitwardenItemMatches(uris, "https://example.com/login")).toBe(false);
    expect(bitwardenItemMatches(uris, "https://other.test/only")).toBe(true);
    expect(bitwardenItemMatches(uris, "https://other.test/else")).toBe(false);
    expect(bitwardenItemMatches([rule(String.raw`^https://example\.com/login$`, BITWARDEN_URI_MATCH.regularExpression), rule("https://example.com", BITWARDEN_URI_MATCH.never)], "https://example.com/login")).toBe(true);
  });
});

describe("Bitwarden URI match fail-closed edges", () => {
  it("does not treat a malformed match as the base-domain default", () => {
    const [saved] = bitwardenUriRules([{ uri: "https://example.com/login", match: "5" }]);
    expect(saved?.match).toBe(-1);
    expect(bitwardenUriMatches(saved!, "https://example.com/login")).toBe(false);
    expect(bitwardenUriMatches(saved!, "https://accounts.example.com/app")).toBe(false);
  });

  it("does not turn a non-web scheme into a web login", () => {
    const saved = rule("mailto:user@example.com");
    expect(bitwardenUriMatches(saved, "https://example.com/login")).toBe(false);
    expect(bitwardenUriMatches(rule("tel:123"), "https://tel/")).toBe(false);
  });

  it("keeps spaces in exact, starts-with, and regular-expression rules", () => {
    expect(bitwardenUriMatches(rule("https://example.com/login ", BITWARDEN_URI_MATCH.exact), "https://example.com/login")).toBe(false);
    expect(bitwardenUriMatches(rule("https://example.com/login ", BITWARDEN_URI_MATCH.exact), "https://example.com/login ")).toBe(true);
    expect(bitwardenUriMatches(rule("https://example.com/path ", BITWARDEN_URI_MATCH.startsWith), "https://example.com/path/page")).toBe(false);
    expect(bitwardenUriMatches(rule("https://example.com/path ", BITWARDEN_URI_MATCH.startsWith), "https://example.com/path more")).toBe(true);
  });

  it("treats a DNS root dot with a port as the same host", () => {
    const saved = rule("https://example.com.:8443/login", BITWARDEN_URI_MATCH.host);
    expect(bitwardenUriMatches(saved, "https://example.com:8443/other")).toBe(true);
  });

  it("interrupts a catastrophically backtracking regular expression, and it then matches nothing", () => {
    const pattern = "^(a+)+$";
    const started = Date.now();
    expect(boundedRegexTest(pattern, `${"a".repeat(40)}!`)).toBe(false);
    // Unbounded, this would backtrack 2^40 times. A loose bound keeps a busy test machine from failing it.
    expect(Date.now() - started).toBeLessThan(BITWARDEN_REGEX_TIMEOUT_MS + 3000);
    const again = Date.now();
    expect(boundedRegexTest(pattern, "aaaa"), "a pattern that ran out of time is not run again").toBe(false);
    expect(Date.now() - again).toBeLessThan(1000);

    const saved = rule("^https://(x+)+$", BITWARDEN_URI_MATCH.regularExpression);
    const before = Date.now();
    expect(bitwardenUriMatches(saved, `https://${"x".repeat(40)}!`)).toBe(false);
    expect(Date.now() - before).toBeLessThan(BITWARDEN_REGEX_TIMEOUT_MS + 3000);
  });

  it("does not run an oversized regular expression or one against an oversized page address", () => {
    expect(boundedRegexTest("^https://example\\.com/", "https://example.com/login")).toBe(true);
    expect(boundedRegexTest(`${"a?".repeat(BITWARDEN_REGEX_PATTERN_MAX)}`, "https://example.com/")).toBe(false);
    expect(boundedRegexTest("^https://example\\.com/", `https://example.com/${"q".repeat(BITWARDEN_REGEX_INPUT_MAX)}`)).toBe(false);
    const oversized = bitwardenUriRules([{ uri: `^https://example\\.com/${"a?".repeat(BITWARDEN_REGEX_PATTERN_MAX)}`, match: BITWARDEN_URI_MATCH.regularExpression }]);
    expect(bitwardenLoginDisposition(oversized), "an oversized pattern is not a login").not.toBe("login");
  });

  it("still matches host mode when the page URL is longer than a saved URI may be", () => {
    const saved = rule("https://example.com/login", BITWARDEN_URI_MATCH.host);
    const page = `https://example.com/login?${"q".repeat(3000)}`;
    expect(bitwardenUriMatches(saved, page)).toBe(true);
  });
});
