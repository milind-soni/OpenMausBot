import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import { botBodyId, isCarvedBody, isObjectBody } from "./bot-body.ts";
import { WINKFOLD_BODY_IDS, WINKFOLD_BODY_WORDS, WINKFOLD_PACKS, isWinkfoldBody, winkfoldAvatar, winkfoldPackBodies } from "./winkfold-bodies.ts";

type CatalogEntry = { id: string; pack: string; slug: string; name: string };
const catalog = createRequire(import.meta.url)("@winkfold/avatars/catalog") as CatalogEntry[];

describe("Winkfold bodies", () => {
  it("carries every avatar in the installed package's catalog once, in its order and under its name", () => {
    expect(WINKFOLD_BODY_IDS).toEqual(catalog.map((entry) => `wf-${entry.pack}-${entry.slug}`));
    expect(new Set(WINKFOLD_BODY_IDS).size).toBe(catalog.length);
    expect(WINKFOLD_PACKS).toEqual([...new Set(catalog.map((entry) => entry.pack))]);
    for (const [index, id] of WINKFOLD_BODY_IDS.entries()) {
      expect(winkfoldAvatar(id)).toEqual({ pack: catalog[index]!.pack, avatar: catalog[index]!.id, name: catalog[index]!.name });
    }
  });

  it("splits the bodies between the packs without losing one", () => {
    expect(WINKFOLD_PACKS.flatMap(winkfoldPackBodies)).toEqual([...WINKFOLD_BODY_IDS]);
    expect(winkfoldPackBodies("bloom")).toHaveLength(8);
  });

  it("names every body in words a bot can write the ids from", () => {
    expect(WINKFOLD_BODY_WORDS).toMatch(/^wf-<pack>-<slug>, with doodles: side-eye, frustrated, /);
    expect(WINKFOLD_BODY_WORDS).toContain("; bauhaus: dizzy, clover, ");
    const written = WINKFOLD_BODY_WORDS.replace("wf-<pack>-<slug>, with ", "").split("; ")
      .flatMap((group) => { const [pack, slugs] = group.split(": "); return slugs!.split(", ").map((slug) => `wf-${pack}-${slug}`); });
    expect(written).toEqual([...WINKFOLD_BODY_IDS]);
  });

  it("keeps a bot that wears one, and tells them apart from the other bodies", () => {
    expect(botBodyId("wf-bauhaus-dizzy")).toBe("wf-bauhaus-dizzy");
    expect(botBodyId("wf-bauhaus-nope")).toBe("cursor");
    expect(isWinkfoldBody("wf-doodles-side-eye")).toBe(true);
    expect(isWinkfoldBody("obj-ghost")).toBe(false);
    expect(isWinkfoldBody("toString")).toBe(false);
    expect(isCarvedBody("wf-doodles-side-eye")).toBe(false);
    expect(isObjectBody("wf-doodles-side-eye")).toBe(false);
  });
});
