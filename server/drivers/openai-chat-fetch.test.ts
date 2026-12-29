import { describe, expect, it } from "vitest";

import { readBoundedJson } from "./openai-chat-fetch.ts";

describe("readBoundedJson", () => {
  it("parses a small JSON body", async () => {
    const response = new Response(JSON.stringify({ data: [{ id: "a" }] }));
    await expect(readBoundedJson(response, 1024)).resolves.toEqual({ data: [{ id: "a" }] });
  });

  it("rejects a body past the byte limit instead of reading it whole", async () => {
    const response = new Response(JSON.stringify({ data: [{ id: "x".repeat(4096) }] }));
    await expect(readBoundedJson(response, 64)).rejects.toThrow(/too large/);
  });

  it("measures the limit on the bytes read, so a leading BOM cannot hide an oversized body", async () => {
    const response = new Response(`\uFEFF{}${" ".repeat(30)}`);
    await expect(readBoundedJson(response, 16)).rejects.toThrow(/too large/);
  });

  it("passes on the read error of a cut-off body instead of parsing the part that arrived", async () => {
    let sent = false;
    const body = new ReadableStream({
      pull(controller) {
        if (!sent) {
          controller.enqueue(new TextEncoder().encode('{"choi'));
          sent = true;
          return;
        }
        controller.error(new Error("terminated"));
      },
    });
    await expect(readBoundedJson(new Response(body), 1024)).rejects.toThrow("terminated");
  });
});
