// The packaged smoke test's check of the first page a window loads (OMB_SMOKE_TEST=1): the preload bridge, the local
// server's health and owner calls, and with OMB_SMOKE_CUA / OMB_SMOKE_BUNDLED_CUA the computer-use helper. It prints one
// `[smoke] renderer-ready` or `[smoke] renderer-failed` line and closes the window unless OMB_SMOKE_KEEP_OPEN=1.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pageInView } from "./place-page.mjs";

const require = createRequire(import.meta.url);
const { STAGE_PREFIX: APPIMAGE_CUA_STAGE_PREFIX } = require("./cua-linux-bundle.cjs");

/**
 * `win`: the window; `page`: the page it shows (place-page.mjs's pageOf). `serverPort()`, `cuaReady()` and
 * `displayMediaRequests()` read main's state when the page has loaded.
 */
export function watchRendererSmoke(win, page, { app, serverPort, cuaReady, displayMediaRequests }) {
  if (process.env.OMB_SMOKE_TEST !== "1") return;
  page.once("did-finish-load", async () => {
    try {
      const result = await page.executeJavaScript(`
        (async () => {
          if (!window.ogb?.getCapabilities) throw new Error("desktop preload bridge is unavailable");
          let crashPromise = null;
          if (${JSON.stringify(process.env.OMB_SMOKE_CUA === "1")}) {
            crashPromise = new Promise((resolve, reject) => {
              const timeout = setTimeout(() => {
                unsubscribe?.();
                reject(new Error("timed out waiting for CUA crash invalidation"));
              }, 10000);
              const unsubscribe = window.ogb.onCapabilitiesChanged((next) => {
                if (next.localComputer.reasonCode !== "daemon-exited") return;
                clearTimeout(timeout);
                unsubscribe();
                resolve(next.localComputer.reasonCode);
              });
            });
          }
          const [initialCapabilities, healthResponse, ownerMutationResponse] = await Promise.all([
            window.ogb.getCapabilities(),
            fetch("/api/health"),
            fetch("/api/auth/stream-ticket", { method: "POST" }),
          ]);
          if (!healthResponse.ok) {
            throw new Error(\`health request failed: \${healthResponse.status} \${healthResponse.statusText}\`);
          }
          const health = await healthResponse.json();
          if (!ownerMutationResponse.ok) {
            throw new Error(
              \`desktop mutation capability failed: \${ownerMutationResponse.status} \${ownerMutationResponse.statusText}\`,
            );
          }
          let capabilities = initialCapabilities;
          let cuaCrashReason = null;
          let cuaRetryStatus = null;
          if (crashPromise) {
            if (!initialCapabilities.localComputer.available) {
              throw new Error("CUA was not ready before the simulated crash");
            }
            cuaCrashReason = await crashPromise;
            cuaRetryStatus = await window.ogb.localControl.retry();
            capabilities = await window.ogb.getCapabilities();
          }
          return {
            initialCapabilities,
            capabilities,
            cuaCrashReason,
            cuaRetryStatus,
            health,
            location: window.location.href,
            title: document.title,
          };
        })()
      `);
      const expectedLocation = `http://127.0.0.1:${serverPort()}/`;
      if (result.location !== expectedLocation) {
        throw new Error(
          `unexpected packaged renderer URL: ${result.location} (expected ${expectedLocation})`,
        );
      }
      if (process.env.OMB_SMOKE_BUNDLED_CUA === "1") {
        const connection = await cuaReady();
        const expectedDriver = path.join(
          process.resourcesPath,
          "cua-linux-x64",
          "cua-driver",
        );
        let exactBundledPath = false;
        try {
          exactBundledPath =
            Boolean(connection?.driver?.path) &&
            fs.realpathSync(connection.driver.path) === fs.realpathSync(expectedDriver);
        } catch {}
        result.cuaRuntime = {
          driverSource: connection?.driver?.source,
          exactBundledPath,
          appImagePrivateStage:
            Boolean(process.env.APPIMAGE) &&
            connection?.driver?.path !== expectedDriver &&
            path.basename(path.dirname(connection?.driver?.path ?? "")).startsWith(
              APPIMAGE_CUA_STAGE_PREFIX,
            ),
          driverPath: connection?.driver?.path,
          driverVersion: connection?.driver?.version,
          daemonPid: connection?.daemon?.pid,
          socketPath: connection?.daemon?.socketPath,
          pidFile: connection?.daemon?.socketPath
            ? path.join(path.dirname(connection.daemon.socketPath), "driver.pid")
            : undefined,
          mcpEnv: connection?.mcp?.env,
        };
      }
      result.hardwareAccelerationEnabled = app.isHardwareAccelerationEnabled();
      result.displayMediaRequests = displayMediaRequests();
      // Whether the page is in a view of its own (the internal --omb-place-page-view switch), as the smoke asked or not.
      result.pageInView = pageInView(win);
      console.log(`[smoke] renderer-ready ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`[smoke] renderer-failed ${error?.stack ?? error}`);
    } finally {
      if (process.env.OMB_SMOKE_KEEP_OPEN !== "1") win.close();
    }
  });
}
