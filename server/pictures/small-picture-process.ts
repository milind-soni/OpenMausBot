import { createRequire } from "node:module";
import type { Resvg as ResvgClass } from "@resvg/resvg-js";
import type { SmallPictureSide } from "../../shared/small-picture.ts";
import { makeSmallPicture } from "./make-small.ts";

const { Resvg } = createRequire(import.meta.url)(process.argv[2]!) as { Resvg: typeof ResvgClass };

process.on("message", (request: { bytes: Uint8Array; side: SmallPictureSide }) => {
  let small: Buffer | null = null;
  try { small = makeSmallPicture(Resvg, Buffer.from(request.bytes), request.side); } catch { /* the picture itself is sent */ }
  process.send!({ small });
  // resvg's memory is not counted by V8, which would let dozens of drawn pictures pile up before it collects them.
  setImmediate(() => globalThis.gc?.());
});
process.once("disconnect", () => process.exit());
