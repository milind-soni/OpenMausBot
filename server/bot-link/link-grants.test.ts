import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ full: false }));

vi.mock("../atomic.ts", async () => {
  const actual = await vi.importActual<typeof import("../atomic.ts")>("../atomic.ts");
  return {
    ...actual,
    writeFileAtomic: (file: string, text: string, options?: { mode?: number }) => {
      if (disk.full) throw new Error("the disk is full");
      return actual.writeFileAtomic(file, text, options);
    },
  };
});

import { createLinkGrants } from "./link-grants.ts";

const PEER = "0123abcd";
/** A second place, so revoking the first still has a file to write (an empty list removes the file instead). */
const OTHER = "4567cdef";

/** A place's grant is what lets work from another server run commands here, so the person's "off" must hold at once
 * and survive a restart. */
describe("a place's command grant", () => {
  let dir = "";
  afterEach(() => { disk.full = false; if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  const grantsIn = (dataDir: string) => createLinkGrants({ dataDir });

  it("ends at once when revoking it could not be written down, and a restart brings back no grant", () => {
    dir = mkdtempSync(join(tmpdir(), "omb-grants-"));
    const grants = grantsIn(dir);
    grants.set(PEER, true);
    grants.set(OTHER, true);
    expect(grants.granted(PEER)).toBe(true);

    disk.full = true;
    expect(() => grants.forget(PEER)).not.toThrow();
    expect(grants.granted(PEER), "the link ended, so the grant ends now").toBe(false);
    expect(grants.granted(OTHER), "another place keeps its grant until a restart").toBe(true);
    const restarted = grantsIn(dir);
    expect(restarted.granted(PEER), "a restart must not bring it back").toBe(false);
    expect(restarted.granted(OTHER), "the file went, so every place asks again").toBe(false);
  });

  it("revokes it for good once the write succeeds", () => {
    dir = mkdtempSync(join(tmpdir(), "omb-grants-"));
    const grants = grantsIn(dir);
    grants.set(PEER, true);
    grants.forget(PEER);
    expect(grants.granted(PEER)).toBe(false);
    expect(grantsIn(dir).granted(PEER), "a restart must not bring it back").toBe(false);
  });
});
