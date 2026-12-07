// Head-to-head load comparison: runs load/load.ts against the Node relay and the compiled Rust omb-relay binary
// with identical traffic parameters, then prints a Markdown summary table.
//
//   pnpm --dir relay load:compare -- --hosts 1000 --sessions 200 --mbps 100 --seconds 15
//   pnpm --dir relay load:compare -- --hosts 1000 --sessions 200 --mbps 100 --seconds 15 --gate
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface LoadReport {
  hosts: number;
  sessions: number;
  seconds: number;
  relayedMbps: number;
  relayCpuCores: number;
  relayRssMbIdle: number;
  relayRssMbPeak: number;
  eventLoopLagP99MsPeak: number;
  latencyMs: { p50: number; p99: number; max: number; samples: number };
  errors: Record<string, number>;
}

const RELAY_DIR = fileURLToPath(new URL("..", import.meta.url));
const RUST_BIN = process.env.RELAY_BIN || join(RELAY_DIR, "rust", "target", "release", process.platform === "win32" ? "omb-relay.exe" : "omb-relay");

function ensureRustBinary(): string {
  if (process.env.RELAY_BIN) {
    if (!existsSync(RUST_BIN)) throw new Error(`RELAY_BIN not found: ${RUST_BIN}`);
    return RUST_BIN;
  }
  execFileSync("cargo", ["build", "--manifest-path", join(RELAY_DIR, "rust", "Cargo.toml"), "--release", "--locked"], {
    cwd: RELAY_DIR,
    stdio: "inherit",
  });
  return RUST_BIN;
}

function parseReport(stdout: string, label: string): LoadReport {
  const start = stdout.lastIndexOf("\n{");
  if (start < 0) throw new Error(`Could not find JSON report in ${label} output:\n${stdout}`);
  return JSON.parse(stdout.slice(start + 1)) as LoadReport;
}

function runOne(label: string, loadArgs: string[], env: NodeJS.ProcessEnv): LoadReport {
  console.log(`\n=== ${label} ===`);
  const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(RELAY_DIR, "load", "load.ts"), ...loadArgs], {
    cwd: RELAY_DIR,
    env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) throw new Error(`${label} load run exited with status ${res.status}`);
  return parseReport(res.stdout ?? "", label);
}

function ratio(nodeVal: number, rustVal: number): string {
  if (rustVal <= 0 || nodeVal <= 0) return "n/a";
  return `${(nodeVal / rustVal).toFixed(2)}×`;
}

function errorTotal(errors: Record<string, number>): number {
  return Object.values(errors).reduce((sum, count) => sum + count, 0);
}

const argv = process.argv.slice(2);
const gate = argv.includes("--gate");
const loadArgs = argv.filter((arg) => arg !== "--gate" && arg !== "--");

const rustBin = ensureRustBinary();
const nodeEnv = { ...process.env };
delete nodeEnv.RELAY_BIN;

const nodeReport = runOne("Node relay", loadArgs, nodeEnv);
const rustReport = runOne("Rust omb-relay", loadArgs, { ...process.env, RELAY_BIN: rustBin });

const rows: Array<[string, string, string, string]> = [
  ["Relayed throughput", `${nodeReport.relayedMbps} Mbps`, `${rustReport.relayedMbps} Mbps`, "—"],
  ["CPU cores", `${nodeReport.relayCpuCores}`, `${rustReport.relayCpuCores}`, `${ratio(nodeReport.relayCpuCores, rustReport.relayCpuCores)} less CPU`],
  ["Idle RSS", `${nodeReport.relayRssMbIdle} MB`, `${rustReport.relayRssMbIdle} MB`, `${ratio(nodeReport.relayRssMbIdle, rustReport.relayRssMbIdle)} less RAM`],
  ["Peak RSS", `${nodeReport.relayRssMbPeak} MB`, `${rustReport.relayRssMbPeak} MB`, `${ratio(nodeReport.relayRssMbPeak, rustReport.relayRssMbPeak)} less RAM`],
  ["Forward p50", `${nodeReport.latencyMs.p50} ms`, `${rustReport.latencyMs.p50} ms`, `${ratio(nodeReport.latencyMs.p50, rustReport.latencyMs.p50)} lower`],
  ["Forward p99", `${nodeReport.latencyMs.p99} ms`, `${rustReport.latencyMs.p99} ms`, `${ratio(nodeReport.latencyMs.p99, rustReport.latencyMs.p99)} lower`],
  ["Errors", `${errorTotal(nodeReport.errors)}`, `${errorTotal(rustReport.errors)}`, "—"],
];

console.log("\n=== Summary ===");
console.log("| Metric | Node relay | Rust omb-relay | Delta |");
console.log("|---|---:|---:|---|");
for (const [metric, n, r, delta] of rows) console.log(`| ${metric} | ${n} | ${r} | ${delta} |`);

if (gate) {
  const failures: string[] = [];
  if (errorTotal(rustReport.errors) > 0) failures.push(`Rust relay reported errors: ${JSON.stringify(rustReport.errors)}`);
  if (rustReport.relayCpuCores >= nodeReport.relayCpuCores) {
    failures.push(`Rust CPU (${rustReport.relayCpuCores}) did not beat Node CPU (${nodeReport.relayCpuCores})`);
  }
  if (rustReport.relayRssMbPeak >= nodeReport.relayRssMbPeak) {
    failures.push(`Rust peak RSS (${rustReport.relayRssMbPeak} MB) did not beat Node peak RSS (${nodeReport.relayRssMbPeak} MB)`);
  }
  if (failures.length) {
    console.error(`\nGATE FAILED:\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("\nGATE PASSED");
}
