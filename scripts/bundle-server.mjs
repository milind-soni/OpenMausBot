// Bundles the harness-server entry points into ESM under dist-server: the
// packaged app ships no node_modules. Entry points keep their exact relative
// paths under dist-server, where the server locates each proxy by path.
import { build } from "esbuild";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { shipAboutDocs } from "../server/self-help.ts";
import { makeBundlesAscii } from "./bundle-ascii.mjs";
import { serverLocalePlugin } from "./server-locale-plugin.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "server");
// The tests name a folder of their own (server/testing/build-server-bundle.ts): theirs is not a build to ship.
const testFolder = process.argv[2];
const outdir = join(root, testFolder ?? "dist-server");

// Clear stale bundles and hashed chunks from earlier builds so Docker and
// desktop packages only ship the current entry points and chunks.
rmSync(outdir, { recursive: true, force: true });

// yaml's Node export is CommonJS with dynamic requires that cannot run once
// inlined into ESM; its browser export is the same parser without them.
const yamlEsmPlugin = {
  name: "yaml-esm",
  setup(build) {
    build.onResolve({ filter: /^yaml$/ }, () => ({
      path: join(root, "node_modules", "yaml", "browser", "index.js"),
    }));
  },
};

// The tests' bundle stands in for the sources, so where the server asks whether it runs from them, it says yes. A built
// server counts itself as an install, registers with OpenMausBot's live connected-apps service, refuses a browser on this
// machine that a development server lets in, and signs ChatGPT accounts in another way.
const RUNS_FROM_SOURCES = 'import.meta.url.endsWith(".ts")';
const standsInForSources = {
  name: "stands-in-for-sources",
  setup(build) {
    if (!testFolder) return;
    build.onLoad({ filter: /[\\/]server[\\/].+\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      return source.includes(RUNS_FROM_SOURCES) ? { contents: source.replaceAll(RUNS_FROM_SOURCES, "true"), loader: "ts" } : undefined;
    });
  },
};

// ws is CommonJS and requires Node's own modules, which an ESM bundle reaches
// only through a require of its own (esbuild otherwise throws "Dynamic require
// of "events" is not supported" when it loads).
const NODE_REQUIRE = {
  js: 'import { createRequire as __ombCreateRequire } from "node:module";\nconst require = __ombCreateRequire(import.meta.url);',
};

// Function names stay in stack traces. Node prints a whole source line with an uncaught error, so no line may be long.
const MINIFY_OPTIONS = {
  minifyWhitespace: true,
  minifySyntax: true,
  lineLimit: 500,
};

// Co-located entry points under dist-server that share ESM chunks and defer
// dynamic imports (vega/vega-lite, imapflow/nodemailer, undici) until needed.
const ENTRY_POINTS = [
  "index.ts",
  "message-search.worker.ts",
  "text-changes.worker.ts",
  "lending-memory.worker.ts",
  "pictures/small-picture-process.ts",
  "host/name-lookup-process.ts",
  // Files' walks of many folders (cloud-sync-walk-thread.ts)
  "cloud-sync-walk.worker.ts",
  // the `openmausbot` command
  "openmausbot.ts",
  "pair-cli.ts",
  "workspace-backup.worker.ts",
  "workspace-backup-job.worker.ts",
  // the stall watch's thread (perf/stall-watch.ts)
  "stall-watch.worker.ts",
  // the doctor's check of messages.db once a server listens (doctor/quick-check-thread.ts)
  "doctor-quick-check.worker.ts",
  // one run of a routine's script, in a thread of its own (routine-script.ts)
  "routine-script.worker.ts",
  // a Cloud server's backup runs it in the home before it packs the volume (cloud-backup-stage.ts)
  "cloud-backup-db-snapshot.ts",
  "platform-backup.ts",
  // the container image's entry point
  "server-launcher.ts",
  // Imported directly by the packaged smoke probes.
  "proxy-paths.ts",
  "local-computer.ts",
  "local-computer-proxy.ts",
  // the hook helper Claude Code runs at PostToolUse/PreCompact/SessionStart/Stop
  "hooks/omb-hook.ts",
  "container-mcp.ts",
  "vps-container-mcp.ts",
  "connector-proxy.ts",
  "mcp-gate.ts",
  "mcp-env-launcher.ts",
  "mcp-remote-proxy.ts",
  "mcp-start.ts",
  "harness-mcp-proxy.ts",
  "drivers/agents-proxy.ts",
  "drivers/dweb-proxy.ts",
  "drivers/phone-proxy.ts",
  "drivers/chatgpt-plan-token-command.ts",
  // Grok Build's engine process: it loads @cursor/sdk from the native module tree at run time
  "drivers/grok-build/bridge.ts",
  // GitHub Copilot's engine process, on @microsoft/copilot-sdk
  "drivers/copilot/bridge.ts",
  // the bot box self-check run by hand or installer
  "bot-box/box-check.ts",
];

// Single-file standalone entry points: copied to remote hosts (meetbot),
// executed inside isolated sandboxes (box-bridge/box-probe), or run as root
// with file-level trust checks (cloud-home-start).
const STANDALONE_ENTRIES = [
  // the OMB Cloud Pro home image's entry point
  "cloud-home-start.ts",
  // the bot box (server/bot-box): the in-box bridge and the probe run inside a box
  "bot-box/box-bridge.ts",
  "bot-box/box-probe.ts",
  // the meeting bot, copied to a cloud computer and run there with its own Node
  "meetings/meetbot.ts",
];

// Keep chunks at the root of dist-server so every import.meta.url lookup
// inside shared modules resolves at the same directory depth as dist-server/index.js.
await build({
  entryPoints: ENTRY_POINTS.map((entry) => join(server, entry)),
  bundle: true,
  splitting: true,
  chunkNames: "[name]-[hash]",
  // @microsoft/copilot-sdk loads it only to run Copilot inside its own process, which the app never does.
  external: ["koffi"],
  platform: "node",
  target: "node20",
  format: "esm",
  outbase: server,
  outdir,
  ...MINIFY_OPTIONS,
  allowOverwrite: true,
  logLevel: "info",
  plugins: [yamlEsmPlugin, serverLocalePlugin, standsInForSources],
  banner: NODE_REQUIRE,
});

await build({
  entryPoints: STANDALONE_ENTRIES.map((entry) => join(server, entry)),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outbase: server,
  outdir,
  ...MINIFY_OPTIONS,
  allowOverwrite: true,
  logLevel: "info",
  plugins: [yamlEsmPlugin, serverLocalePlugin, standsInForSources],
  banner: NODE_REQUIRE,
});

// External MCP clients launch this as an independent stdio process, so release
// users need no repository, TypeScript, pnpm or node_modules.
await build({
  entryPoints: [join(root, "scripts", "mcp-server.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: join(outdir, "mcp-server.js"),
  ...MINIFY_OPTIONS,
  allowOverwrite: true,
  logLevel: "info",
  plugins: [serverLocalePlugin],
});

// `openmausbot serve --tunnel` spawns the connector guardian as its own
// process, so it must exist as a file beside the server.
await build({
  entryPoints: [join(root, "electron", "managed-companion-guardian-main.mjs")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: join(outdir, "tunnel-guardian.js"),
  ...MINIFY_OPTIONS,
  allowOverwrite: true,
  logLevel: "info",
});

// A Team Cloud serves this to the team's IT, who run it inside their own
// network (server/network-connector-script.ts): one file, nothing to install.
await build({
  entryPoints: [join(root, "scripts", "network-connector.mjs")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: join(outdir, "network-connector.js"),
  allowOverwrite: true,
  logLevel: "info",
});

// Runs itself when executed directly, so it must never be inlined into another
// entry.
await build({
  entryPoints: [join(root, "scripts", "prepare-cloudflared.mjs")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: join(outdir, "prepare-cloudflared.js"),
  ...MINIFY_OPTIONS,
  allowOverwrite: true,
  logLevel: "info",
});

// The enterprise layer (enterprise/LICENSE; delete the folder for pure OSS).
// Shipped bundled to dist-server/enterprise/server/index.js, where the server
// finds it; its own license travels with it.
if (existsSync(join(root, "enterprise", "server", "index.ts"))) {
  await build({
    entryPoints: [join(root, "enterprise", "server", "index.ts")],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile: join(outdir, "enterprise", "server", "index.js"),
    ...MINIFY_OPTIONS,
    allowOverwrite: true,
    logLevel: "info",
    plugins: [serverLocalePlugin, standsInForSources],
  });
  copyFileSync(join(root, "enterprise", "LICENSE"), join(outdir, "enterprise", "LICENSE"));
}

// The packaged desktop and the container launcher run this bootstrap to turn on Node's compile cache.
// Copied, not bundled: esbuild would inline index.js into it.
copyFileSync(join(root, "scripts", "desktop-server-entry.mjs"), join(outdir, "desktop-entry.mjs"));

// The model catalog snapshot (server/model-catalog/catalog.ts) is read from
// disk, not inlined: 1.5 MB of JSON has no place in index.js. The bundle looks
// for it under model-catalog/ beside itself. Its MIT notice is inside the file.
const catalogSnapshot = join(outdir, "model-catalog", "models-dev.snapshot.json");
mkdirSync(dirname(catalogSnapshot), { recursive: true });
copyFileSync(join(server, "model-catalog", "models-dev.snapshot.json"), catalogSnapshot);

// The starter apps' pages (server/local-apps/starters.ts), read from local-apps/starters/ beside the bundle.
cpSync(join(server, "local-apps", "starters"), join(outdir, "local-apps", "starters"), { recursive: true });

// Qwen loads this with NODE_OPTIONS=--require before its own code (server/drivers/acp/stdio-write-guard.ts).
// Copied, not bundled: Node's --require loads CommonJS, and the path has to exist inside the bot box.
const stdioGuard = join(outdir, "drivers", "acp", "stdio-write-guard.cjs");
mkdirSync(dirname(stdioGuard), { recursive: true });
copyFileSync(join(server, "drivers", "acp", "stdio-write-guard.cjs"), stdioGuard);

// OpenCode loads this directory as a configured plugin (server/drivers/acp/opencode-system.ts).
cpSync(join(server, "drivers", "acp", "opencode-system-prompt"), join(outdir, "drivers", "acp", "opencode-system-prompt"), { recursive: true });

// The docs pages app_settings about answers from (server/self-help.ts), read from docs/ beside the bundle.
shipAboutDocs(readFileSync(join(root, "skills", "openmausbot-docs", "SKILL.md"), "utf8"), join(root, "docs"), join(outdir, "docs"));

// Pi loads this through its own jiti and supplies TypeBox. Inline our local
// policy module so the extension also works without the source checkout;
// keep the Pi-owned dependency external and retain the .ts loading contract.
const piMcpExtSrc = join(server, "drivers", "pi-mcp-extension.ts");
const piMcpExtDest = join(outdir, "drivers", "pi-mcp-extension.ts");
mkdirSync(dirname(piMcpExtDest), { recursive: true });
await build({ entryPoints: [piMcpExtSrc], outfile: piMcpExtDest, bundle: true,
  platform: "node", target: "node24", format: "esm", external: ["typebox"], });

makeBundlesAscii(outdir);

// Desktop resources live outside app.asar, so its package.json cannot mark
// these .js bundles as ESM. Do not inherit a user's CommonJS package scope.
// The version rides along: an image ships dist-server without the root
// package.json, and the server reports this one (server/environment.ts).
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(join(outdir, "package.json"), `${JSON.stringify({ type: "module", version })}\n`);
