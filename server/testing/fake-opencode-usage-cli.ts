#!/usr/bin/env node
// Fake of the opencode CLI's `api --standalone GET /api/experimental/usage/limits` surface for usage tests.
// Env knobs: FAKE_OPENCODE_USAGE_MODE ok (default) | unsupported | fail | bad-json
//   FAKE_OPENCODE_USAGE_JSON  what the usage read prints in ok mode
//   FAKE_OPENCODE_USAGE_ARGS  path for { args, env } written on each call
//   FAKE_OPENCODE_USAGE_VERSION  printed for --version (default "opencode 1.19.4")
import { writeFileSync } from "node:fs";

if (process.argv.includes("--version")) {
  process.stdout.write(`${process.env.FAKE_OPENCODE_USAGE_VERSION ?? "opencode 1.19.4"}\n`);
  process.exit(0);
}
if (process.env.FAKE_OPENCODE_USAGE_ARGS) {
  writeFileSync(process.env.FAKE_OPENCODE_USAGE_ARGS, JSON.stringify({
    args: process.argv.slice(2),
    env: {
      OPENCODE_DISABLE_MODELS_FETCH: process.env.OPENCODE_DISABLE_MODELS_FETCH,
      HOME: process.env.HOME,
      ...(process.env.OPENCODE_CONFIG_CONTENT !== undefined ? { OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT } : {}),
    },
  }));
}
const mode = process.env.FAKE_OPENCODE_USAGE_MODE ?? "ok";
if (mode === "ok") process.stdout.write(process.env.FAKE_OPENCODE_USAGE_JSON ?? "{}");
else if (mode === "unsupported") { process.stderr.write("HTTP 404 Not Found\n"); process.exit(1); }
else if (mode === "fail") { process.stderr.write("usage read failed\n"); process.exit(1); }
else if (mode === "bad-json") process.stdout.write("not json");
else { process.stderr.write(`unknown mode ${mode}\n`); process.exit(1); }
