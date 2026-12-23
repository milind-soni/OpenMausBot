import { describe, expect, it } from "vitest";

import { DriverError } from "./cdp/errors.ts";
import { agentUrl, personUrl } from "./dispatch.ts";

/** A URL that carries `user:pass@` shows one host in the address bar and connects to another, so every
 * validator in the app rejects it. A bot's address goes through the same rule. */
describe("agentUrl", () => {
  it("refuses a URL with embedded credentials", () => {
    for (const raw of ["https://user:pass@github.com/o/r", "https://trusted.example@evil.example/x", "http://user@127.0.0.1:9222/"]) {
      expect(() => agentUrl(raw), raw).toThrow(DriverError);
    }
  });

  it("opens plain http(s), about:blank and data: as before", () => {
    expect(agentUrl("https://example.com/path")).toBe("https://example.com/path");
    expect(agentUrl("example.com")).toBe("https://example.com/");
    expect(agentUrl("about:blank")).toBe("about:blank");
    expect(agentUrl("data:text/plain,hello")).toBe("data:text/plain,hello");
  });

  it("refuses a scheme that is not a web address", () => {
    expect(() => agentUrl("file:///etc/passwd")).toThrow(DriverError);
  });
});

describe("personUrl", () => {
  it("still refuses embedded credentials", () => {
    expect(personUrl("https://user:pass@example.com/")).toBeNull();
    expect(personUrl("https://example.com/")).toBe("https://example.com/");
  });
});
