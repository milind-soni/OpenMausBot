import { afterEach, describe, expect, it, vi } from "vitest";
import { BundledCMapReader, BundledStandardFonts, bundledPdfAssetCounts } from "./pdf-assets";

afterEach(() => vi.unstubAllGlobals());

describe("bundled pdf.js assets", () => {
  it("ships every character map and standard font pdfjs-dist has", () => {
    expect(bundledPdfAssetCounts.cMaps).toBeGreaterThan(150);
    expect(bundledPdfAssetCounts.standardFonts).toBeGreaterThan(10);
    expect(bundledPdfAssetCounts.licenses).toBe(3);
  });

  it("reads a Japanese character map and a standard font from the app's own files", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      return new Response(new Uint8Array([1, 2, 3]));
    });
    await expect(new BundledCMapReader().fetch({ name: "UniJIS-UCS2-H" })).resolves.toEqual({ cMapData: new Uint8Array([1, 2, 3]), isCompressed: true });
    await expect(new BundledStandardFonts().fetch({ filename: "FoxitSerif.pfb" })).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(requested).toHaveLength(2);
    for (const url of requested) expect(url).not.toMatch(/^https?:/);
  });

  it("refuses a name the app does not ship instead of reaching out", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(new BundledCMapReader().fetch({ name: "../../secret" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
