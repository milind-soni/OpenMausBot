import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { launchVerificationServer, verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { waitForExit } from "./cleanup.ts";
import { certificateFixture, rosterFixture, TEST_CLIENT, TEST_ISSUER, TEST_TENANT } from "./entra-test-fixtures.ts";

export interface EntraServerFixture {
  dataDir: string;
  url: string;
  usersFile: string;
  privateKeyFile: string;
  certificateFile: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

export async function launchEntraServerFixture(entraFetchPort?: number): Promise<EntraServerFixture> {
  const session = await launchVerificationServer();
  const { dataDir, url, logPath } = session.info;
  await waitForExit(session.child, { signal: "SIGTERM" });
  const certificate = certificateFixture(dataDir);
  const usersFile = rosterFixture(dataDir);
  const port = Number(new URL(url).port);
  let child: ChildProcess | null = null;
  async function start(): Promise<void> {
    const log = openSync(logPath, "a", 0o600);
    child = spawn(process.execPath, [
      "--experimental-strip-types",
      "--import", fileURLToPath(new URL("./fake-entra-fetch.ts", import.meta.url)),
      fileURLToPath(new URL("../index.ts", import.meta.url)),
    ], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: {
        ...verificationServerEnvironment({}, dataDir, port),
        OMB_ENTRA_OIDC_ENABLED: "true",
        OMB_ENTRA_OIDC_ISSUER: TEST_ISSUER,
        OMB_ENTRA_OIDC_TENANT_ID: TEST_TENANT,
        OMB_ENTRA_OIDC_CLIENT_ID: TEST_CLIENT,
        OMB_PUBLIC_URL: "https://app.example.com",
        OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE: certificate.keyFile,
        OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE: certificate.certFile,
        OMB_ENTRA_OIDC_USERS_FILE: usersFile,
        OMB_EMAIL_OTP_ENABLED: "false",
        ...(entraFetchPort ? { OMB_TEST_ENTRA_FETCH_PORT: String(entraFetchPort) } : {}),
      },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
  }
  async function stop(): Promise<void> {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    child = null;
  }
  return {
    dataDir, url, usersFile, privateKeyFile: certificate.keyFile, certificateFile: certificate.certFile, start, stop,
    restart: async () => { await stop(); await start(); },
    close: async () => { await stop(); await session.close(); },
  };
}
