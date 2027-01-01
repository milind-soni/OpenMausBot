// The app's language packs (src/locales/*.json) hold every screen's words, about 13 MB. The server reads only the lines
// it writes itself, the "server.", "suggestion.card." and "watch.card." keys (server/server-lines.ts), so the server's bundles carry
// only those.
import { readFileSync } from "node:fs";

const SERVER_KEYS = ["server.", "suggestion.card.", "watch.card."];
const PACK = /[\\/]src[\\/]locales[\\/][a-z0-9-]+\.json$/;

/** The pack with only the server's own keys. */
export function serverLinesOnly(pack) {
  return Object.fromEntries(Object.entries(pack).filter(([key]) => SERVER_KEYS.some((prefix) => key.startsWith(prefix))));
}

export const serverLocalePlugin = {
  name: "server-locale",
  setup(build) {
    build.onLoad({ filter: PACK }, (args) => ({
      contents: JSON.stringify(serverLinesOnly(JSON.parse(readFileSync(args.path, "utf8")))),
      loader: "json",
    }));
  },
};
