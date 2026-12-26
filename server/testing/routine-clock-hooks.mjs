// Loaded with --import in fixtures when OMB_TEST_ROUTINE_CLOCK=1: writing a number of milliseconds to
// <data dir>/routine-clock-ms moves the clock the routine scheduler reads (server/routines.ts) on by that much, and
// nothing else, and its timer looks again every quarter second, so a fixture can bring a routine's time without sitting
// through it. Which occurrence runs, where and how often does not change. A process with no data dir (a fake engine that
// inherited the options) loads it as a no-op.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

const dataDir = process.env.OMB_DATA_DIR;
if (process.env.OMB_TEST_ROUTINE_CLOCK === "1" && dataDir) {
  const marker = join(dataDir, "routine-clock-ms");
  globalThis.ombRoutineClockSkew = 0;
  setInterval(() => {
    try { globalThis.ombRoutineClockSkew = Number(readFileSync(marker, "utf8")) || 0; } catch { /* not moved yet */ }
  }, 20).unref();
  const target = new URL("../routines.ts", import.meta.url).href;
  const seams = [
    ["    this.now = options.now ?? Date.now;",
      "    this.now = options.now ?? (() => Date.now() + (globalThis.ombRoutineClockSkew ?? 0));"],
    ["  start() {\n    if (this.closing || this.timer) return;\n",
      "  start() {\n    if (this.closing || this.timer) return;\n    this.ombClockLook ??= setInterval(() => this.timer?.poke(), 250).unref();\n"],
  ];
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== target) return result;
      // A Windows checkout has CRLF line endings, and one seam spans two lines.
      let source = String(result.source).replaceAll("\r\n", "\n");
      for (const [from, to] of seams) {
        if (source.split(from).length !== 2) throw new Error(`The routine clock seam changed: ${from}`);
        source = source.replace(from, to);
      }
      return { ...result, source };
    },
  });
}
