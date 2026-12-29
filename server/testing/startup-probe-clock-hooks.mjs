// Loaded with --import by a Team Cloud fixture. In a start with OMB_TEST_STARTUP_PROBE_CLOCK=1 the server asks its remote
// tool servers whether they have apps (server/chat-apps-mcp.ts) a second after it starts instead of 20, so a test can
// watch that without sitting through the wait; any other start is left alone. Which servers are asked does not change.
import { registerHooks } from 'node:module';
import { sep } from 'node:path';

const home = process.env.HOME;
const dataDir = process.env.OMB_DATA_DIR;
if (process.env.OMB_TEST_STARTUP_PROBE_CLOCK === '1') {
  if (!home || !dataDir || !dataDir.startsWith(home + sep)) throw new Error('The startup probe clock requires an explicitly isolated fixture');
  const apps = new URL('../chat-apps-mcp.ts', import.meta.url).href;
  const from = 'const STARTUP_PROBE_DELAY_MS = 20_000;';
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== apps) return result;
      const source = String(result.source);
      if (source.split(from).length !== 2) throw new Error(`Startup probe clock seam changed: ${from}`);
      return { ...result, source: source.replace(from, 'const STARTUP_PROBE_DELAY_MS = 1_000;') };
    },
  });
}
