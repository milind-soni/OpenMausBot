import { endQuietlyOnClosedPipe, exitAfterFlush } from "./exit.ts";

endQuietlyOnClosedPipe();

async function run([command, ...rest]: readonly string[]): Promise<number> {
  // The shell asks this on every Tab, so it loads only what answers it.
  if (command === "__complete") return (await import("./headless/complete.ts")).answerTab(rest);
  // The sentinel, run from here, reads the server's own lines back in every language it writes them in.
  const [{ main }] = await Promise.all([import("./cli.ts"), import("./server-line-packs.ts")]);
  return main();
}

run(process.argv.slice(2)).then(exitAfterFlush, (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  exitAfterFlush(1);
});
