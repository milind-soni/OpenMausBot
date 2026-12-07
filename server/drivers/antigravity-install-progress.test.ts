import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { afterEach, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { installAntigravityCli, type AntigravityInstallStep } from "./antigravity-cli-install.ts";
import type { AntigravityCliReleaseAsset } from "./antigravity-cli-release.ts";

const WINDOWS = process.platform === "win32";
const NAME = WINDOWS ? "agy.exe" : "antigravity";
const scratch: string[] = [];
const folder = () => { const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-progress-")); scratch.push(directory); return directory; };
afterEach(async () => { for (const directory of scratch.splice(0)) await removeTempDir(directory); });

async function release(version: string) {
  let bytes: Buffer;
  if (WINDOWS) bytes = Buffer.from(`MZ fixture ${version}`);
  else {
    const source = folder();
    writeFileSync(join(source, NAME), `#!/bin/sh\necho ${version}\n${"#".repeat(3 * 1024 * 1024)}\n`, { mode: 0o755 });
    const archive = join(folder(), "cli.tar.gz");
    await tar.c({ gzip: false, file: archive, cwd: source, portable: true }, [NAME]);
    bytes = readFileSync(archive);
  }
  const asset: AntigravityCliReleaseAsset = {
    version, url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-1/fixture`,
    sha512: createHash("sha512").update(bytes).digest("hex"), executable: { name: NAME }, format: WINDOWS ? "executable" : "tar.gz",
  };
  return { asset, bytes };
}

it("says how much has come down of what Google's server named, then that it checks the CLI starts", async () => {
  const { asset, bytes } = await release("1.5.9");
  const steps: AntigravityInstallStep[] = [];
  const fetchImpl = (async () => {
    const response = new Response(bytes, { headers: { "content-length": String(bytes.length) } });
    Object.defineProperty(response, "url", { value: asset.url });
    return response;
  }) as unknown as typeof fetch;
  await installAntigravityCli(asset, { root: folder(), fetchImpl, progress: (step) => steps.push(step) });
  expect(steps[0]).toEqual({ phase: "downloading", bytes: 0, total: bytes.length });
  if (!WINDOWS) expect(steps.some((step) => step.phase === "downloading" && step.bytes > 0 && step.bytes <= bytes.length)).toBe(true);
  expect(steps.at(-1)).toEqual({ phase: "checking" });
});

it("says Google's download server could not be reached, and what to check, when the download never starts", async () => {
  const { asset } = await release("1.5.9");
  const fetchImpl = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  await expect(installAntigravityCli(asset, { root: folder(), fetchImpl }))
    .rejects.toThrow("Could not reach Google's download server (fetch failed). Check this computer's internet connection, then try again.");
});
