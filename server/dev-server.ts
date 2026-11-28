// `pnpm dev:server`: the harness from a source checkout, whose UI reaches it through Vite's dev proxy in a browser on
// this machine. OMB_DEV_TRUST_LOCAL_BROWSER=0 tries the sign-in a self-hosted server asks a browser for.
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

if (existsSync(".env.local")) {
  const local = parseEnv(readFileSync(".env.local", "utf8"));
  for (const key of ["OMB_GOOGLE_PHOTOS_CLIENT_ID", "OMB_GOOGLE_PHOTOS_CLIENT_SECRET", "OMB_GOOGLE_PHOTOS_REDIRECT_URI"]) {
    if (process.env[key] === undefined && local[key] !== undefined) process.env[key] = local[key];
  }
}
process.env.OMB_DEV_TRUST_LOCAL_BROWSER ??= "1";
await import("./index.ts");
