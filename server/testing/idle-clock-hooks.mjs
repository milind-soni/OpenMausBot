// Loaded with --import in isolated fixtures when OMB_TEST_IDLE_CLOCK=1: OMB_SESSION_IDLE_MS may go down to a second
// instead of ten, so a fixture can watch an idle engine close without sitting through it. Which engines close, and how
// long one started ahead waits for its first message, does not change.
import { registerHooks } from 'node:module';

const dataDir = process.env.OMB_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.OMB_TEST_IDLE_CLOCK !== '1') {
  throw new Error('The idle clock requires an explicitly isolated fixture');
}
const idle = new URL('../drivers/session-idle.ts', import.meta.url).href;
const from = 'const MINIMUM_IDLE_MS = 10_000;';
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== idle) return result;
    const source = String(result.source);
    if (source.split(from).length !== 2) throw new Error(`Idle clock seam changed: ${from}`);
    return { ...result, source: source.replace(from, 'const MINIMUM_IDLE_MS = 1_000;') };
  },
});
