import { endQuietlyOnClosedPipe, exitAfterFlush } from "./exit.ts";

endQuietlyOnClosedPipe();

async function run(argv: readonly string[]): Promise<number> {
  // The shell asks this on every Tab, so it loads only what answers it.
  if (argv[0] === "__complete") return (await import("./headless/complete.ts")).answerTab(argv.slice(1));
  const routed = (await import("./cli-usage.ts")).routeCli(argv);
  if (routed.headless) return (await import("./headless/main.ts")).runHeadless(routed.argv);
  // The sentinel, run from here, reads the server's own lines back in every language it writes them in.
  const [{ main }] = await Promise.all([import("./cli.ts"), import("./server-line-packs.ts")]);
  return main();
}

run(process.argv.slice(2)).then(exitAfterFlush, (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  exitAfterFlush(1);
});
