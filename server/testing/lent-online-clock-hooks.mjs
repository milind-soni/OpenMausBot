// Loaded with --import in isolated fixtures when OMB_TEST_LENT_CLOCK=1: a lent computer's long poll is held 2 s instead
// of 20, and a computer counts as online for 8 s after its last poll instead of 40 (the same ratio of four polls), so a
// fixture can see a computer that went away go offline without sitting through 40 s. What online means does not change.
import { registerHooks } from 'node:module';
import { join } from 'node:path';

// The fixture's data folder is the .openmausbot folder of its own throwaway home.
const home = process.env.HOME;
if (!home || process.env.OMB_DATA_DIR !== join(home, '.openmausbot') || process.env.OMB_TEST_LENT_CLOCK !== '1') throw new Error('The lent computer clock requires an explicitly isolated fixture');
const sharedComputers = new URL('../shared-computers.ts', import.meta.url).href;
const seams = [
  ['Date.now() - entry.seen < 40_000;', 'Date.now() - entry.seen < 8_000;'],
  ['const timer = setTimeout(wake, 20_000);', 'const timer = setTimeout(wake, 2_000);'],
];
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== sharedComputers) return result;
    let source = String(result.source);
    for (const [from, to] of seams) {
      if (source.split(from).length !== 2) throw new Error(`Lent computer clock seam changed: ${from}`);
      source = source.replace(from, to);
    }
    return { ...result, source };
  },
});
