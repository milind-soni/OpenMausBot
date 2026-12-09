// Loaded with --import by a My Cloud fixture when OMB_TEST_CONNECTIONS_CLOCK=1: a bot's "connections to make" line reads
// the connected-apps service again after a second instead of 20, so a test can watch an app get connected without
// sitting through the wait. What is read, and what the line says, do not change.
import { registerHooks } from 'node:module';
import { sep } from 'node:path';

const home = process.env.HOME;
const dataDir = process.env.OMB_DATA_DIR;
if (!home || !dataDir || !dataDir.startsWith(home + sep) || process.env.OMB_TEST_CONNECTIONS_CLOCK !== '1') {
  throw new Error('The connections clock requires an explicitly isolated fixture');
}
const prompt = new URL('../cloud-connections-prompt.ts', import.meta.url).href;
const from = 'const COMPOSIO_TTL_MS = 20_000;';
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== prompt) return result;
    const source = String(result.source);
    if (source.split(from).length !== 2) throw new Error(`Connections clock seam changed: ${from}`);
    return { ...result, source: source.replace(from, 'const COMPOSIO_TTL_MS = 1_000;') };
  },
});
