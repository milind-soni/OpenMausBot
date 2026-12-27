import type { ChildProcess } from "node:child_process";

import { captureCliTree, killCliTree } from "../procs.ts";

/** A server run as process 1 of a container (`docker run -i`) never sees SIGTERM unless it handles it, and leaves only at
 * end of input. MCP 2026-07-28 (stdio, Shutdown) closes the input first, but a server that saves on SIGTERM then leaves
 * before the signal and saves nothing, so the signal goes first and this is its time to save. */
const END_OF_INPUT_AFTER_TERM_MS = 1_000;

/** Ends a tool server that talks over stdio. Whether its whole tree is confirmed gone. */
export async function stopStdioServer(child: ChildProcess): Promise<boolean> {
  // Windows reaps the tree via taskkill /T, which can exceed shorter budgets on a loaded machine;
  // elsewhere the budget is the TERM grace before KILL, not a verdict race, so it stays short.
  if (process.platform === "win32") return killCliTree(child, 15_000).catch(() => false);
  const endOfInput = setTimeout(() => {
    // Its helpers can be found only while it runs, and this is what ends it.
    captureCliTree(child);
    // destroy, not end: a request still being written is dropped, where end would wait for the server to read it.
    child.stdin?.destroy();
  }, END_OF_INPUT_AFTER_TERM_MS).unref();
  try {
    return await killCliTree(child, 5_000).catch(() => false);
  } finally {
    clearTimeout(endOfInput);
  }
}
