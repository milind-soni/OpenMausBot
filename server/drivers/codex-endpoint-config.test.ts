import { describe, expect, it } from "vitest";

import { decodeRoutedCodexConfig, endpointCodexArgs } from "./codex-endpoint-config.ts";

describe("Codex direct API endpoint config", () => {
  it("keeps web search at the provider default unless turned off", () => {
    const on = decodeRoutedCodexConfig({ url: "https://gateway.example/v1", models: ["ergo-1"] });
    expect(on).toEqual({ url: "https://gateway.example/v1", models: ["ergo-1"] });
    expect(endpointCodexArgs(on).join(" ")).not.toContain("web_search");

    const off = decodeRoutedCodexConfig({ url: "https://gateway.example/v1", models: ["ergo-1"], webSearch: false });
    expect(off.webSearch).toBe(false);
    expect(endpointCodexArgs(off)).toEqual(expect.arrayContaining(["-c", 'web_search="disabled"']));
  });

  it("refuses a webSearch value other than false", () => {
    expect(() => decodeRoutedCodexConfig({ url: "https://gateway.example/v1", models: ["ergo-1"], webSearch: true })).toThrow(/Invalid/);
    expect(() => decodeRoutedCodexConfig({ url: "https://gateway.example/v1", models: ["ergo-1"], webSearch: "disabled" })).toThrow(/Invalid/);
  });
});
