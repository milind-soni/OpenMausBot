import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import type { Resvg as ResvgClass } from "@resvg/resvg-js";
import type { SmallPictureSide } from "../../shared/small-picture.ts";
import { makeSmallPicture } from "./make-small.ts";

const { Resvg } = createRequire(import.meta.url)((workerData as { resvg: string }).resvg) as { Resvg: typeof ResvgClass };

parentPort!.on("message", (request: { bytes: Uint8Array; side: SmallPictureSide }) => {
  let small: Buffer | null = null;
  try { small = makeSmallPicture(Resvg, Buffer.from(request.bytes), request.side); } catch { /* the picture itself is sent */ }
  parentPort!.postMessage({ small });
});
