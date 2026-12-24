import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { testCliBinary } from "./cli-probe.ts";
import { DATA_DIR } from "./config.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import { antigravityRuntimesRoot } from "./engine-roots.ts";
import { installFakeManagedCli } from "./testing/antigravity-native-fixture.ts";

afterEach(() => rmSync(join(antigravityRuntimesRoot(DATA_DIR), `${process.platform}-${process.arch}`), { recursive: true, force: true }));

it("accepts the path antigravity for an Antigravity account before the app installs the CLI, and reports its version after", async () => {
  await expect(testCliBinary("antigravity", AntigravityDriver)).resolves.toMatchObject({ ok: true });
  installFakeManagedCli(DATA_DIR);
  await expect(testCliBinary("antigravity", AntigravityDriver)).resolves.toEqual({ ok: true, version: "1.5.14", message: "Runs the Google Antigravity CLI installed here." });
});

it("accepts the path that asks for the pinned runtime for an Antigravity account before the app installs it", async () => {
  await expect(testCliBinary("agy_acp_server", AntigravityDriver)).resolves.toMatchObject({ ok: true });
});

it("says what an Antigravity path runs instead of accepting an old CLI it would refuse", async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const directory = mkdtempSync(join(tmpdir(), "omb-cli-probe-agy-"));
  try {
    installFakeManagedCli(DATA_DIR);
    await expect(testCliBinary("agy", AntigravityDriver)).resolves.toMatchObject({ ok: true, version: "1.5.14" });
    // A script under the name is the editor's launcher: never started, so the path runs the app's copy.
    const launcher = join(directory, "agy");
    writeFileSync(launcher, "#!/bin/sh\necho 1.5.20\n");
    chmodSync(launcher, 0o755);
    await expect(testCliBinary(launcher, AntigravityDriver)).resolves.toMatchObject({ ok: true, version: "1.5.14" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
