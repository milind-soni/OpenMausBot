// Loaded with --import in isolated fixtures when OMB_TEST_APPROVAL_CLOCK=1: while <data dir>/expire-approvals
// exists, every pending Claude ask (claude-asks.ts) hits its fifteen-minute deadline. No authorization or dispatch decision changes.
import { registerHooks } from 'node:module';
import { join } from 'node:path';
const dataDir = process.env.OMB_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.OMB_TEST_APPROVAL_CLOCK !== '1') {
  throw new Error('The approval clock requires an explicitly isolated fixture');
}
const marker = join(dataDir, 'expire-approvals');
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith('/server/drivers/claude-asks.ts')) return result;
    const source = String(result.source);
    // The asks' one timer is the only setTimeout in its scope.
    const anchor = 'const timeoutMs = opts.timeoutMs ?? 15 * 60_000;';
    if (source.split(anchor).length !== 2) throw new Error('Claude ask timer seam changed');
    return { ...result, source: `
      import { existsSync as approvalMarkerExists } from 'node:fs';
      function approvalFixtureTimeout(callback, _delay) {
        const timer = setInterval(() => {
          if (!approvalMarkerExists(${JSON.stringify(marker)})) return;
          clearInterval(timer);
          callback();
        }, 25);
        return timer;
      }
    ` + source.replace(anchor, `${anchor} const setTimeout = approvalFixtureTimeout;`) };
  },
});
