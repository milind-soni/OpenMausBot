import { registerHooks } from 'node:module';

const dataDir = process.env.OMB_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.OMB_TEST_KEEPWARM_CLOCK !== '1') {
  throw new Error('The keep-warm clock requires an explicitly isolated fixture');
}
const keepWarm = new URL('../cache-keepwarm.ts', import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== keepWarm) return result;
    const source = String(result.source);
    const anchor = 'export const PING_AFTER_MS = 50 * 60_000;';
    if (source.split(anchor).length !== 2) throw new Error('Keep-warm clock seam changed');
    return { ...result, source: source.replace(anchor, 'export const PING_AFTER_MS = 1_000;') };
  },
});
