// A file whose every test starts a server of its own spends seconds of each test on the boot (compiling, opening the
// stores, the starter bot), while the test itself mostly waits on its fake engines. `spareServers()` starts the next
// test's server while the current one runs, so the boot overlaps the wait. Each test still gets a fresh server and data
// folder of its own; only the start moves earlier.
import { afterAll } from "vitest";

import type { VerificationServer } from "../../scripts/control-omb.ts";

type Spare = { key: string; server: Promise<VerificationServer> };

const discard = (spare: Spare | undefined) => {
  if (spare) void spare.server.then((server) => server.close(), () => {});
};

/**
 * Returns `take(key, launch)`: a server launched with `launch()`, the spare started during the previous test when that
 * one was launched with the same `key` (the launch's options, so a spare never carries another test's configuration),
 * and starts the spare for the next test. A spare is only started while consecutive tests share a key, so a file whose
 * keys keep changing does not boot two servers a test. A spare that failed to start is replaced by a fresh launch. The
 * last spare is closed with the file.
 */
export function spareServers(): (key: string, launch: () => Promise<VerificationServer>) => Promise<VerificationServer> {
  let spare: Spare | undefined;
  let lastKey: string | undefined;
  afterAll(async () => {
    const last = spare;
    spare = undefined;
    if (last) await last.server.then((server) => server.close(), () => {});
  });
  return (key, launch) => {
    const ready = spare?.key === key ? spare.server.catch(() => launch()) : (discard(spare), launch());
    spare = undefined;
    if (lastKey === undefined || lastKey === key) {
      const next = launch();
      next.catch(() => {});
      spare = { key, server: next };
    }
    lastKey = key;
    return ready;
  };
}
