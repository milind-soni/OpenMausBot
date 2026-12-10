import { describe, expect, it } from "vitest";

import { localServerSlots, MAX_DETECTED_SLOTS, probeLocalServerSlots, serverRoot, slotsFromProps } from "./local-server-slots.ts";

const answering = (status: number, body: unknown, seen: Array<{ url: string; init?: RequestInit }> = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

describe("slots a local model server reports", () => {
  it("reads llama.cpp's /props at the server root, with the key, and uses its explicit slot count", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    expect(await probeLocalServerSlots("http://127.0.0.1:18080/v1", "sk-local", answering(200, { total_slots: 3 }, seen))).toBe(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("http://127.0.0.1:18080/props");
    expect((seen[0]!.init?.headers as Record<string, string>).authorization).toBe("Bearer sk-local");
    expect(localServerSlots("http://127.0.0.1:18080/v1/", "sk-local")).toBe(3);
  });

  it("caps a large slot count and keeps one for llama.cpp's automatic slots, which share one cache", async () => {
    expect(await probeLocalServerSlots("http://127.0.0.1:18081/v1", undefined, answering(200, { total_slots: 16 }))).toBe(MAX_DETECTED_SLOTS);
    expect(localServerSlots("http://127.0.0.1:18081/v1")).toBe(MAX_DETECTED_SLOTS);
    expect(await probeLocalServerSlots("http://127.0.0.1:18082/v1", undefined, answering(200, { total_slots: 4 }))).toBe(1);
    expect(localServerSlots("http://127.0.0.1:18082/v1")).toBe(1);
  });

  it("stays at one request at a time when the server does not say, refuses, times out or answers nonsense", async () => {
    expect(await probeLocalServerSlots("http://127.0.0.1:18083/v1", undefined, answering(404, { error: "not found" }))).toBe(1);
    expect(await probeLocalServerSlots("http://127.0.0.1:18084/v1", undefined, answering(401, { total_slots: 8 }))).toBe(1);
    expect(await probeLocalServerSlots("http://127.0.0.1:18085/v1", undefined, answering(200, "<html>"))).toBe(1);
    const refused = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    expect(await probeLocalServerSlots("http://127.0.0.1:18086/v1", undefined, refused)).toBe(1);
    expect(localServerSlots("http://127.0.0.1:18086/v1")).toBe(1);
    expect(localServerSlots("http://127.0.0.1:18087/v1")).toBe(1);
  });

  it("keeps a server's own path but drops the /v1 the API sits under", () => {
    expect(serverRoot("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080");
    expect(serverRoot("http://box.local:8080/llama/v1/")).toBe("http://box.local:8080/llama");
    expect(serverRoot("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  });

  it("only trusts whole slot counts of two or more", () => {
    for (const body of [null, "x", {}, { total_slots: "8" }, { total_slots: 1 }, { total_slots: 0 }, { total_slots: 2.5 }, { total_slots: -3 }]) {
      expect(slotsFromProps(body)).toBe(1);
    }
    expect(slotsFromProps({ total_slots: 2 })).toBe(2);
  });
});
