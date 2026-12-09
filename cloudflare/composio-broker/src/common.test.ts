import { describe, expect, it } from "vitest";

import { registrationKey } from "./common";

const from = (ip: string | null, userAgent = "agent/1") =>
  registrationKey(new Request("https://broker.example/v1/installations", { headers: { ...(ip ? { "cf-connecting-ip": ip } : {}), "user-agent": userAgent } }));

describe("registrationKey", () => {
  it("gives one address the same key whatever User-Agent it sends", async () => {
    expect(await from("203.0.113.7", "a")).toBe(await from("203.0.113.7", "b"));
    expect(await from("203.0.113.7")).not.toBe(await from("203.0.113.8"));
  });

  it("gives every address in one IPv6 /64 the same key, however it is written, and another /64 its own", async () => {
    const prefix = await from("2001:db8:0:1::1");
    expect(await from("2001:0db8:0000:0001:ffff:ffff:ffff:fffe")).toBe(prefix);
    expect(await from("2001:DB8:0:1:a:b:c:d")).toBe(prefix);
    expect(await from("2001:db8:0:2::1")).not.toBe(prefix);
  });

  it("treats an IPv4-mapped IPv6 address as the IPv4 address, and keeps one bucket for a request with none", async () => {
    expect(await from("::ffff:203.0.113.7")).toBe(await from("203.0.113.7"));
    expect(await from(null, "a")).toBe(await from(null, "b"));
  });
});
