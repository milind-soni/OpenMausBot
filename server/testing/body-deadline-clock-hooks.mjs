// Loaded with --import by a Team Cloud fixture when OMB_TEST_BODY_DEADLINE_CLOCK=1: a request whose body stops arriving
// is ended with its 408 after 3 seconds instead of 55, so a test can watch the deadline without sitting through it. What
// is timed, how the 408 is written and what is left alone (a request without a body) do not change.
import { registerHooks } from 'node:module';
import { sep } from 'node:path';

const home = process.env.HOME;
const dataDir = process.env.OMB_DATA_DIR;
if (!home || !dataDir || !dataDir.startsWith(home + sep) || process.env.OMB_TEST_BODY_DEADLINE_CLOCK !== '1') {
  throw new Error('The body deadline clock requires an explicitly isolated fixture');
}
export const TEST_BODY_DEADLINE_MS = 3_000;
const deadline = new URL('../body-deadline.ts', import.meta.url).href;
const from = 'export const BODY_DEADLINE_MS = 55_000;';
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== deadline) return result;
    const source = String(result.source);
    if (source.split(from).length !== 2) throw new Error(`Body deadline clock seam changed: ${from}`);
    return { ...result, source: source.replace(from, `export const BODY_DEADLINE_MS = ${TEST_BODY_DEADLINE_MS};`) };
  },
});
