import { describe, expect, it, vi } from "vitest";

import { capabilitiesProblem, clearImageCatalogCache, openrouterImageCapabilities, parseImageCatalog } from "./image-model-capabilities.ts";

const answer = {
  data: [
    {
      id: "meta/muse-image-2",
      supported_parameters: {
        aspect_ratio: { type: "enum", values: ["1:1", "3:4"] },
        resolution: { type: "enum", values: ["1K", "4K"] },
        output_format: { type: "enum", values: ["png", "webp"] },
        input_references: { type: "range", min: 0, max: 10 },
      },
    },
  ],
};

describe("image model capabilities", () => {
  it("reads a model's shapes, resolution tiers and file types from the catalog", () => {
    expect(parseImageCatalog(answer).get("meta/muse-image-2")).toEqual({
      aspect: ["1:1", "3:4"],
      resolution: ["1K", "4K"],
      outputFormat: ["png", "webp"],
      maxReferences: 10,
      parameters: answer.data[0]!.supported_parameters,
    });
    expect(parseImageCatalog({ data: [{ id: "recraft/remove-background", supported_parameters: {} }] }).get("recraft/remove-background")).toEqual({
      aspect: undefined,
      resolution: undefined,
      outputFormat: undefined,
      maxReferences: null,
      parameters: {},
    });
    expect(parseImageCatalog({}).size).toBe(0);
    expect(parseImageCatalog({ data: [{ name: "no id" }] }).size).toBe(0);
  });

  it("does not start the retry backoff when the caller aborts the read", async () => {
    clearImageCatalogCache();
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    expect(await openrouterImageCapabilities("meta/muse-image-2", fetchMock, controller.signal)).toBeNull();
    const recover = vi.fn(async () => new Response(JSON.stringify(answer)));
    expect(await openrouterImageCapabilities("meta/muse-image-2", recover)).toMatchObject({ aspect: ["1:1", "3:4"] });
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("leaves omitted catalog parameter lists to OpenRouter instead of refusing them", () => {
    const capabilities = { aspect: undefined, resolution: undefined, outputFormat: undefined, maxReferences: null };
    expect(capabilitiesProblem(capabilities, { aspect: "3:4", resolution: "4K", outputFormat: "webp" })).toBeNull();
  });

  it("reads the catalog once and keeps that read for later calls", async () => {
    clearImageCatalogCache();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(answer)));
    await openrouterImageCapabilities("meta/muse-image-2", fetchMock);
    await openrouterImageCapabilities("meta/muse-image-2", fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("waits before retrying a read that failed instead of retrying on every call", async () => {
    clearImageCatalogCache();
    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    await openrouterImageCapabilities("meta/muse-image-2", offline);
    await openrouterImageCapabilities("meta/muse-image-2", offline);
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it("knows nothing when the catalog cannot be read, and refuses nothing then: OpenRouter clamps or refuses it", async () => {
    clearImageCatalogCache();
    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    expect(await openrouterImageCapabilities("meta/muse-image-2", offline)).toBeNull();
    expect(capabilitiesProblem(null, { aspect: "3:4", resolution: "4K", outputFormat: "webp" })).toBeNull();
  });

  it("names what the model does take when it refuses a shape, a resolution or a file type", () => {
    const capabilities = { aspect: ["1:1", "3:4"], resolution: ["1K", "4K"], outputFormat: ["png"], maxReferences: 10 };
    expect(capabilitiesProblem(capabilities, { aspect: "3:4", resolution: "4K", outputFormat: "png" })).toBeNull();
    expect(capabilitiesProblem(capabilities, { aspect: "16:9" })).toBe("This model does not take the shape 16:9. It takes: 1:1, 3:4.");
    expect(capabilitiesProblem(capabilities, { resolution: "2K" })).toBe("This model does not take the resolution 2K. It takes: 1K, 4K.");
    expect(capabilitiesProblem(capabilities, { outputFormat: "jpeg" })).toBe("This model does not take the file type jpeg. It takes: png.");
    expect(capabilitiesProblem({ aspect: [], resolution: [], outputFormat: [], maxReferences: null }, { resolution: "1K" })).toBe("This model takes no resolution choice; leave it out.");
  });

  it("refuses more reference images than the model takes, and says nothing when the most is unknown", () => {
    const capabilities = { aspect: ["1:1"], resolution: [], outputFormat: [], maxReferences: 5 };
    expect(capabilitiesProblem(capabilities, { references: 5 })).toBeNull();
    expect(capabilitiesProblem(capabilities, { references: 6 })).toBe("This model takes up to 5 reference images; 6 were given.");
    expect(capabilitiesProblem({ ...capabilities, maxReferences: null }, { references: 6 })).toBeNull();
  });
});
