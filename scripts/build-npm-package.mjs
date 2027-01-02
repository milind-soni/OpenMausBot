// Assemble the `openmausbot` npm package: the self-contained server bundle,
// the built UI, the bundled skills and the CLI, with a package.json of its
// own. `npx openmausbot serve` then needs Node 24+ and nothing else.
//
//   pnpm build:server && pnpm exec vite build && node scripts/build-npm-package.mjs
//   cd release/npm && npm pack        # or npm publish --access public
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "release", "npm");
const app = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

for (const required of ["dist-server/index.js", "dist-server/openmausbot.js", "dist/index.html"]) {
  if (!existsSync(join(root, required))) {
    console.error(`missing ${required}: run \`pnpm build:server && pnpm exec vite build\` first`);
    process.exit(1);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, "dist-server"), join(out, "dist-server"), { recursive: true });
cpSync(join(root, "dist"), join(out, "dist"), { recursive: true });
if (existsSync(join(root, "skills"))) cpSync(join(root, "skills"), join(out, "skills"), { recursive: true });
// The enterprise layer, under the path the server loads it from.
// Source-available under its own license; inert without OMB_LICENSE_KEY.
const enterpriseBundle = join(root, "dist-server", "enterprise", "server", "index.js");
if (existsSync(enterpriseBundle)) {
  mkdirSync(join(out, "enterprise", "server"), { recursive: true });
  copyFileSync(enterpriseBundle, join(out, "enterprise", "server", "index.js"));
  for (const file of ["LICENSE", "README.md"]) {
    if (existsSync(join(root, "enterprise", file))) copyFileSync(join(root, "enterprise", file), join(out, "enterprise", file));
  }
}
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));

// The bin lives next to the bundle so serverEntry() finds index.js by path.
copyFileSync(join(root, "scripts", "npm-cli.mjs"), join(out, "cli.js"));
copyFileSync(join(root, "server", "old-node.mjs"), join(out, "dist-server", "old-node.mjs"));

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: "openmausbot",
      version: app.version,
      description: "Run the OpenMausBot server anywhere and pair your devices to it",
      license: "Apache-2.0",
      type: "module",
      bin: { openmausbot: "cli.js" },
      // Never bundled, so npm installs them beside the server: DuckDB and
      // resvg are native addons that npm picks per platform from their
      // optional packages, the 1Password SDK reads its WebAssembly core
      // from beside itself, and the server loads the Claude Agent SDK and
      // Grok Build's Cursor SDK by name at run time (see loadClaudeSdk and
      // drivers/grok-build/bridge.ts), so they must ship in dependencies.
      dependencies: {
        "@1password/sdk": app.dependencies["@1password/sdk"],
        "@anthropic-ai/claude-agent-sdk": app.dependencies["@anthropic-ai/claude-agent-sdk"],
        "@cursor/sdk": app.dependencies["@cursor/sdk"],
        "@duckdb/node-api": app.dependencies["@duckdb/node-api"],
        "@resvg/resvg-js": app.dependencies["@resvg/resvg-js"],
      },
      files: ["cli.js", "dist-server", "dist", "skills", "enterprise", "LICENSE", "README.md"],
      engines: app.engines,
      repository: { type: "git", url: "https://github.com/milind-soni/OpenMausBot.git" },
      homepage: "https://github.com/milind-soni/OpenMausBot#readme",
      keywords: ["openmausbot", "agents", "self-hosted", "server"],
    },
    null,
    2,
  ) + "\n",
);

writeFileSync(
  join(out, "README.md"),
  `# openmausbot

Your own team of AI bots, with guided terminal setup. Requires Node 24+.

\`\`\`sh
npm install -g openmausbot
openmausbot
\`\`\`

Or run \`npx openmausbot\` without a global install. Use the same command next
time; \`openmausbot start\` is an alias for the bare command.

First launch: use arrow keys and Enter (numbered choices in plain terminals) to choose
ChatGPT/Codex, Claude Code, or an API service; sign in or paste a hidden API
key; choose a model and save. Setup asks before installing a missing Codex
or Claude CLI. The saved model applies only to new bots; existing bots and
conversations keep their settings.

One optional step connects your phone, defaulting to Skip for now. Choose
an explicitly approved managed public HTTPS endpoint protected by pairing,
existing Tailscale, or an HTTPS reverse proxy you already configured.
Managed access uses a separate OpenMausBot account and asks permission for
the public endpoint and possible connector download. The pairing page and
basic server identity are public; chat and settings require pairing.
Tailscale must already be installed and signed in on both devices.

After the HTTPS connection is checked, scan the QR with your phone. When
you pair an Android phone the QR is an app link, so scan it inside the
OpenMausBot app; the web address is printed below it if you would rather
use a browser. On iPhone or iPad, scan with Camera for Safari, or use the
app's own scanner. Choose Connect on the phone; scanning alone is not a
completed pairing. Codes
are private, single-use, and expire after ten minutes. Guided phone
access permits chat and approvals, not settings or pairing administration.
Localhost and a bare LAN address cannot connect your phone to this server.

Later launches reuse your saved choices and open OpenMausBot on this computer.
Keep the terminal open: this is a foreground server, not a background
service. Ctrl-C or closing the terminal window stops the server without
deleting saved work. Automatic browser opening uses only the local address;
it is skipped for SSH and headless sessions, and can be disabled with
\`--no-open\`. If the browser asks for a code, type the one on the screen.

\`\`\`sh
openmausbot setup          # reconfigure AI and optional phone access; not a reset
openmausbot --no-open      # do not open a browser
openmausbot --local        # ignore saved remote access for this launch
openmausbot --no-pair      # suppress phone prompts and invitations
openmausbot pair --phone   # another phone while the HTTPS server is running
openmausbot sessions       # list devices; sessions revoke ID signs one out
openmausbot serve          # no onboarding prompts; explicit remote flags for services
\`\`\`

Stop an existing server before reconfiguring or changing access mode.
\`--local\` preserves your saved choice for next time. \`--no-pair\` does not
turn off saved remote access; use \`--local\` for that on a new launch.
With a custom \`--data-dir\` or \`--port\`, keep using those options when
starting and pairing.

API services include OpenAI, OpenRouter, Groq, and compatible
endpoints.
API connections currently support chat only. Setup asks before a short,
potentially billable API test; native setup confirms sign-in, with model
access checked when you send a message. API billing is separate from
ChatGPT/Claude subscriptions. New API keys in config.json and managed
account credentials in tunnel-account.json are plaintext, not encrypted,
with owner-only permissions (0600 on Unix). Keep these files private.

Ctrl-C before saving AI setup leaves its pending OMB changes unapplied.
During the later phone step, it keeps the AI setup already saved and exits
without starting a server. Completed installs and sign-ins remain; run
\`openmausbot setup\` to continue without deleting your data.

For a service, use \`serve --tunnel\` after \`login\` for managed HTTPS,
\`serve --tailscale\` for your tailnet, or your own reverse proxy. The
\`login\` command signs in to an OpenMausBot account, not an AI provider;
it does not start the tunnel itself.

Talk to your bots without leaving the terminal: every bot, group chat and
conversation in one window, live.

\`\`\`sh
openmausbot chat
openmausbot completion     # Tab finishes commands and the names of your bots
\`\`\`

Scripts, CI and other agents can drive a running workspace without a screen:
set a team up from a file, give a bot one job and wait until it and every
teammate it asked are done, and export what they made.

\`\`\`sh
openmausbot team apply team.yaml
openmausbot run "Room Lead" "Rehearse the launch of https://example.com" --export ./out
openmausbot help run       # every verb: doctor, run, wait, send, export, events, team, engine, connect, mcp
\`\`\`

[Setup guide](https://github.com/milind-soni/OpenMausBot/blob/main/docs/cli-onboarding.md)
· [Scripts and CI](https://github.com/milind-soni/OpenMausBot/blob/main/docs/headless-cli.md)
· [Hosting guide](https://github.com/milind-soni/OpenMausBot/blob/main/docs/self-hosting.md)
`,
);
console.log(`npm package assembled at ${out} (openmausbot@${app.version})`);
