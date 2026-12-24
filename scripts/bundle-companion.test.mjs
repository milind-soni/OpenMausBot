import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { bundleCompanion } from "./bundle-companion.mjs";

it("loads the packaged companion without node_modules beneath a CommonJS parent", async () => {
  const stage = mkdtempSync(join(tmpdir(), "omb-companion-bundle-"));
  try {
    writeFileSync(join(stage, "package.json"), '{"type":"commonjs"}\n');
    const outdir = join(stage, "companion");
    await bundleCompanion(outdir);
    const options = {
      cwd: stage,
      env: {
        ...process.env,
        NODE_PATH: "",
        OMB_DATA_DIR: join(stage, "data"),
        // Reach the application's own startup validation without opening
        // listeners, advertising the fixture or contacting a harness.
        OMB_PORT: "8799",
        OMB_COMPANION_PORT: "8799",
      },
      encoding: "utf8",
      timeout: 10_000,
    };
    // A temp directory beneath the checkout could accidentally find its
    // dependencies. Verify isolation before trusting the startup result.
    const bareImport = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('ws')"], options);
    expect(bareImport.stderr).toContain("ERR_MODULE_NOT_FOUND");
    const client = spawnSync(process.execPath, ["--input-type=module", "-e",
      "const { desktopSession } = await import('./companion/desktop.js'); if (typeof desktopSession !== 'function') process.exit(1);",
    ], options);
    expect(client.status).toBe(0);
    const run = spawnSync(process.execPath, [join(outdir, "index.js")], options);
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr.trim()).toBe("OMB_COMPANION_PORT is set to port 8799, which is the harness itself. Pick another port.");
    expect(readFileSync(join(outdir, "ws-LICENSE.txt"), "utf8")).toContain("Permission is hereby granted");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});
