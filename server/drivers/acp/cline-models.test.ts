import { describe, expect, it, vi } from "vitest";

import { clinePassModels, clineTierModels, clineTierProvider } from "./cline-models.ts";

describe("clineTierModels", () => {
  it("parses clinePass and free entries, updates clinePassModels, and preserves last across failures", async () => {
    const valid = await clineTierModels(vi.fn(async () => new Response(JSON.stringify({
      clinePass: [{ id: "cline-pass/alpha-pro", name: "Alpha Pro" }],
      free: [{ id: "cline-free/beta-mini", name: "Beta Mini" }],
    }), { status: 200 })));

    expect(valid).toEqual([
      { id: "cline-pass/alpha-pro", label: "Alpha Pro (ClinePass)" },
      { id: "cline-free/beta-mini", label: "Beta Mini (free)" },
    ]);
    expect(clinePassModels()).toEqual(["cline-pass/alpha-pro"]);
    expect(clineTierProvider("cline-pass/alpha-pro")).toBe("cline-pass");
    expect(clineTierProvider("cline-free/beta-mini")).toBe("cline");
    expect(clineTierProvider("openai/gpt-5")).toBeUndefined();

    const errorCancel = vi.fn(async () => {});
    const errorResponse = new Response("unavailable", { status: 503 });
    Object.defineProperty(errorResponse, "body", { value: { cancel: errorCancel } });
    expect(await clineTierModels(vi.fn(async () => errorResponse))).toEqual(valid);
    expect(errorCancel).toHaveBeenCalledTimes(1);

    const oversizedCancel = vi.fn(async () => {});
    const oversizedResponse = new Response(JSON.stringify({ free: [] }), {
      status: 200,
      headers: { "content-length": String(256 * 1024 + 1) },
    });
    Object.defineProperty(oversizedResponse, "body", { value: { cancel: oversizedCancel } });
    expect(await clineTierModels(vi.fn(async () => oversizedResponse))).toEqual(valid);
    expect(oversizedCancel).toHaveBeenCalledTimes(1);

    let streamCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(128 * 1024).fill(97));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    expect(await clineTierModels(vi.fn(async () => new Response(stream, { status: 200 })))).toEqual(valid);
    expect(streamCancelled).toBe(true);

    for (const badBody of ["not-json{", JSON.stringify(null), JSON.stringify([]), JSON.stringify("text")]) {
      expect(await clineTierModels(vi.fn(async () => new Response(badBody, { status: 200 })))).toEqual(valid);
    }
    expect(await clineTierModels(vi.fn(async () => { throw new Error("network"); }))).toEqual(valid);
  });

  it("clears previously cached options when the provider returns explicit empty arrays, including BOM-prefixed JSON", async () => {
    const bomPayload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ clinePass: [], free: [] }), "utf8"),
    ]);
    const empty = await clineTierModels(vi.fn(async () => new Response(bomPayload, { status: 200 })));
    expect(empty).toEqual([]);
    expect(clinePassModels()).toEqual([]);
  });
});
