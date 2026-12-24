import { describe, expect, it } from "vitest";
import { modelProviderPreset, PROVIDER_ICON_MAX_BYTES, PROVIDER_ICON_PRESETS, providerIconError } from "./provider-icon";

describe("provider icon validation", () => {
  it("accepts known presets and bounded raster data", () => {
    expect(providerIconError({ kind: "preset", preset: "openai" })).toBeNull();
    expect(providerIconError({ kind: "custom", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" })).toBeNull();
    expect(providerIconError({ kind: "custom", dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAADAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAABv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAECP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD60CH//2Q==" })).toBeNull();
    expect(providerIconError({ kind: "custom", dataUrl: "data:image/webp;base64,UklGRjQAAABXRUJQVlA4ICgAAABQAQCdASoDAAIAAgA0JaAABDOAAP7fgD//7B3//nAf/84D+l4HAAAA" })).toBeNull();
    expect(providerIconError({ kind: "custom", dataUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAfQq+L1v/+BiOh/AAA=" })).toBeNull();
  });

  it("rejects remote URLs, forged media types, and oversized payloads", () => {
    expect(providerIconError({ kind: "custom", dataUrl: "https://example.test/icon.png" })).toContain("PNG");
    expect(providerIconError({ kind: "custom", dataUrl: "data:image/png;base64,/9j/AA==" })).toContain("file type");
    expect(providerIconError({ kind: "custom", dataUrl: "data:image/png;base64,iVBORw0KGgo=" })).toContain("incomplete");
    const oversized = Buffer.alloc(PROVIDER_ICON_MAX_BYTES + 1).toString("base64");
    expect(providerIconError({ kind: "custom", dataUrl: `data:image/jpeg;base64,${oversized}` })).toContain("128 KB");
  });
});

describe("a model catalog's provider id", () => {
  it("finds the preset mark under the ids gateways use", () => {
    expect(modelProviderPreset("google")).toBe("google");
    expect(modelProviderPreset(" X-AI ")).toBe("xai");
    expect(modelProviderPreset("amazon-bedrock")).toBe("aws");
    expect(modelProviderPreset("meta-llama")).toBe("meta");
    expect(modelProviderPreset("mistralai")).toBe("mistral");
    expect(modelProviderPreset("moonshotai")).toBe("moonshot");
    for (const preset of PROVIDER_ICON_PRESETS) expect(modelProviderPreset(preset)).toBe(preset);
  });

  it("finds none for a provider without a mark, an empty id or an inherited name", () => {
    for (const id of ["acme", "", "   ", "toString", "__proto__", undefined]) expect(modelProviderPreset(id)).toBeNull();
  });
});
