import { describe, expect, it } from "vitest";

import { digestPinnedOnly } from "../src/images.ts";

const HOME = `ghcr.io/milind-soni/openmausbot-cloud-home@sha256:${"a".repeat(64)}`;
const CONNECTOR = `ghcr.io/milind-soni/mausbot-connector@sha256:${"b".repeat(64)}`;

describe("the check a caller gets when it names none", () => {
  it("accepts a home image pinned by digest, and the connector's own", async () => {
    await expect(digestPinnedOnly(HOME, { kind: "home", current: null })).resolves.toBeUndefined();
    await expect(digestPinnedOnly(CONNECTOR, { kind: "connector", current: null })).resolves.toBeUndefined();
  });

  it("refuses a tag, another registry, another repository and a short digest", async () => {
    const refused = [
      "ghcr.io/milind-soni/openmausbot-cloud-home:latest",
      `docker.io/milind-soni/openmausbot-cloud-home@sha256:${"a".repeat(64)}`,
      `ghcr.io/attacker/openmausbot-cloud-home@sha256:${"a".repeat(64)}`,
      "ghcr.io/milind-soni/openmausbot-cloud-home@sha256:abc",
      HOME.toUpperCase(),
    ];
    for (const image of refused) {
      await expect(digestPinnedOnly(image, { kind: "home", current: null }), image).rejects.toThrow("a home runs only");
    }
  });

  it("keeps each kind to its own image", async () => {
    await expect(digestPinnedOnly(HOME, { kind: "connector", current: null })).rejects.toThrow("the connector runs only");
    await expect(digestPinnedOnly(CONNECTOR, { kind: "home", current: null })).rejects.toThrow("a home runs only");
  });
});