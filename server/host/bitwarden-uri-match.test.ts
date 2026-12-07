import { describe, expect, it } from "vitest";

import { BITWARDEN_DEFAULT_URI_MATCH, BITWARDEN_URI_MATCH, bitwardenItemMatches, bitwardenUriMatches, bitwardenUriRules, type BitwardenUriRule } from "./bitwarden-uri-match.ts";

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
    expect(bitwardenUriMatches(rule("https://localhost/login"), "http://localhost/other"), "no registrable domain").toBe(false);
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

  it("still matches host mode when the page URL is longer than a saved URI may be", () => {
    const saved = rule("https://example.com/login", BITWARDEN_URI_MATCH.host);
    const page = `https://example.com/login?${"q".repeat(3000)}`;
    expect(bitwardenUriMatches(saved, page)).toBe(true);
  });
});
