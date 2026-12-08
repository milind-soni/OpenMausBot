import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { buildErrorPage } from "./error-pages.mjs";
import {
  buildRegistryRecoveryPage,
  createRegistryRecoveryController,
  parseRecoveryChoiceUrl,
  readRegistryStop,
  RECOVERY_URL_PREFIX,
  REGISTRY_RECOVERY_ENV,
  REGISTRY_STOP_FILE,
} from "./registry-recovery.mjs";

function withTmpDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "omb-desktop-recovery-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("desktop registry recovery (stage c2 PR 15)", () => {
  it("reads valid registry-stop.json and ignores missing or invalid choices", () => {
    withTmpDir((dir) => {
      assert.equal(readRegistryStop(dir), null);
      writeFileSync(path.join(dir, REGISTRY_STOP_FILE), JSON.stringify({
        reason: "evidence_newer_generation",
        message: "registry.db is 4 changes behind registry.generation",
        gap: 4,
        choices: [
          { id: "restore-copy", label: "Restore newest copy", description: "Restores from registry-backups/." },
          { id: "keep-rows", label: "Keep threads as they are", description: "Aligns generation.", recommended: true },
          { id: "rm-rf", label: "Invalid", description: "Must be filtered out" },
        ],
      }));
      const stop = readRegistryStop(dir);
      assert.ok(stop);
      assert.equal(stop.reason, "evidence_newer_generation");
      assert.equal(stop.gap, 4);
      assert.deepEqual(stop.choices.map((c) => c.id), ["restore-copy", "keep-rows"]);
    });
  });

  it("buildErrorPage renders the recovery buttons and escapes HTML when registryStop is provided", () => {
    const notice = {
      reason: "db_missing_or_damaged",
      message: "OpenMausBot startup failed: <registry.db> is missing.",
      choices: [
        { id: "restore-copy", label: "Restore copy", description: "Uses registry-backups/.", recommended: true },
        { id: "before-rows", label: "Last full copy", description: "Uses bots.before-rows.json." },
      ],
    };
    const dataUrl = buildErrorPage({ allPortsOccupied: false, logDir: "/tmp/logs", registryStop: notice });
    const html = decodeURIComponent(dataUrl.replace("data:text/html;charset=utf-8,", ""));
    assert.ok(html.includes("&lt;registry.db&gt; is missing."));
    assert.ok(html.includes(`href="${RECOVERY_URL_PREFIX}restore-copy"`));
    assert.ok(html.includes(`href="${RECOVERY_URL_PREFIX}before-rows"`));
    assert.ok(html.includes("Recommended"));
    assert.ok(html.includes("Nothing is deleted"));
    assert.equal(dataUrl, buildRegistryRecoveryPage(notice, { logDir: "/tmp/logs" }));
  });

  it("parseRecoveryChoiceUrl accepts only known recovery choices", () => {
    assert.equal(parseRecoveryChoiceUrl(`${RECOVERY_URL_PREFIX}restore-copy`), "restore-copy");
    assert.equal(parseRecoveryChoiceUrl(`${RECOVERY_URL_PREFIX}keep-rows?foo=1`), "keep-rows");
    assert.equal(parseRecoveryChoiceUrl(`${RECOVERY_URL_PREFIX}unknown`), null);
    assert.equal(parseRecoveryChoiceUrl("https://example.com"), null);
  });

  it("controller intercepts recovery button navigation, injects one-shot OMB_REGISTRY_RECOVERY, and loads live URL", async () => {
    await withTmpDir(async (dir) => {
      writeFileSync(path.join(dir, REGISTRY_STOP_FILE), JSON.stringify({
        reason: "evidence_newer_generation",
        message: "behind by 2",
        choices: [{ id: "keep-rows", label: "Keep rows", description: "Continue" }],
      }));
      const seenEnv = [];
      let liveLoaded = false;
      let errorLoaded = false;
      let navHandler = null;
      const win = {
        isDestroyed: () => false,
        webContents: { on: (event, fn) => { if (event === "will-navigate") navHandler = fn; } },
      };
      const controller = createRegistryRecoveryController({
        getDataDir: () => dir,
        restartServer: async () => {
          seenEnv.push(controller.consumeEnv());
          return true;
        },
        loadLiveUrl: () => { liveLoaded = true; },
        loadErrorPage: () => { errorLoaded = true; },
      });
      controller.attachWindow(win);
      assert.ok(navHandler);

      let prevented = false;
      navHandler({ preventDefault: () => { prevented = true; } }, `${RECOVERY_URL_PREFIX}keep-rows`);
      assert.equal(prevented, true);
      await new Promise((r) => setTimeout(r, 10));

      assert.deepEqual(seenEnv, [{ [REGISTRY_RECOVERY_ENV]: "keep-rows" }]);
      assert.deepEqual(controller.consumeEnv(), {});
      assert.equal(liveLoaded, true);
      assert.equal(errorLoaded, false);
    });
  });
});
