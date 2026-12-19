import { createGateway, parseS3Config, createS3SnapshotManager } from "./server.ts";
import { projectActivityReporterFromEnv } from "./project-activity.ts";

const tokenSha256 = process.env.OMB_COMPUTER_GATEWAY_TOKEN_SHA256;
if (!tokenSha256 || !/^[0-9a-f]{64}$/.test(tokenSha256)) {
  console.error("OMB_COMPUTER_GATEWAY_TOKEN_SHA256 must be set to a 64-character hex SHA-256 hash");
  process.exit(1);
}

const port = parseInt(process.env.OMB_COMPUTER_GATEWAY_PORT ?? "8787", 10);
const workspace = process.env.OMB_COMPUTER_WORKSPACE ?? "/home/cua/workspace";
const cuaExecutable = process.env.OMB_CUA_EXECUTABLE ?? "/usr/local/libexec/openmausbot/cua-driver";
const cuaSocket = process.env.OMB_CUA_SOCKET ?? "/run/user/1000/openmausbot-cua.sock";

// Parse S3 snapshot config (all-or-nothing env vars)
const s3Config = parseS3Config();
let s3SnapshotManager = undefined;
if (s3Config) {
  s3SnapshotManager = createS3SnapshotManager(s3Config, workspace);
  // Restore must complete before server.listen
  try {
    await s3SnapshotManager.restore();
  } catch (err) {
    console.error("S3 snapshot restore failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const activityReporter = projectActivityReporterFromEnv();
const { server, close } = createGateway({
  tokenSha256,
  port,
  workspace,
  cuaExecutable,
  cuaSocket,
  s3SnapshotManager,
  onActivity: activityReporter ? () => activityReporter.report() : undefined,
});

server.listen(port, "0.0.0.0", () => {
  console.error(`computer-gateway listening on 0.0.0.0:${port}`);
});

let closing = false;
const onSignal = async () => {
  if (closing) return;
  closing = true;
  let exitCode = 0;
  try {
    await close();
  } catch (err) {
    console.error("Error during shutdown:", err instanceof Error ? err.message : String(err));
    exitCode = 1;
  }
  // If final sync failed, the error is captured in snapshot state
  if (s3SnapshotManager) {
    const state = s3SnapshotManager.getState();
    if (state.lastError) {
      console.error("Final sync error:", state.lastError);
      exitCode = 1;
    }
  }
  process.exit(exitCode);
};

process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);