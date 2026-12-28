// Loaded with --import in fixtures when OMB_TEST_CHECK_BACK_CLOCK=1: writing a number of milliseconds to
// <data dir>/check-back-clock-ms moves the clock check-backs read (server/host/check-backs.ts) on by that much, and
// nothing else, and their timer looks again every quarter second, so a fixture need not sit through the one-minute
// minimum. The look that a busy conversation gets in any case is put off, so only the end of its turn starts one there.
// Whether, where and for whom a check-back starts does not change. A process with no data dir (a fake engine
// that inherited the options) loads it as a no-op.
import { registerHooks } from "node:module";
import { join } from "node:path";

const dataDir = process.env.OMB_DATA_DIR;
if (process.env.OMB_TEST_CHECK_BACK_CLOCK === "1" && dataDir) {
  const target = new URL("../host/check-backs.ts", import.meta.url).href;
  const marker = JSON.stringify(join(dataDir, "check-back-clock-ms"));
  const seams = [
    ["export const BUSY_RETRY_MS = 15_000;", "export const BUSY_RETRY_MS = 600_000;"],
    ["  const now = deps.now ?? Date.now;",
      `  const now = deps.now ?? (() => { try { return Date.now() + (Number(readFileSync(${marker}, "utf8")) || 0); } catch { return Date.now(); } });`],
    ["      if (timer) return;\n      timer = startDueTimer({",
      "      if (timer) return;\n      setInterval(() => timer?.poke(), 250).unref();\n      timer = startDueTimer({"],
  ];
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== target) return result;
      // A Windows checkout has CRLF line endings, and one seam spans two lines.
      let source = String(result.source).replaceAll("\r\n", "\n");
      for (const [from, to] of seams) {
        if (source.split(from).length !== 2) throw new Error(`The check-back clock seam changed: ${from}`);
        source = source.replace(from, to);
      }
      return { ...result, source };
    },
  });
}
