// The files of a GitHub repository out of its packed download, read as it comes in and never unpacked to disk.
import { createHash } from "node:crypto";

import type { Codec } from "tar";

export const gitBlobSha = (bytes: Uint8Array): string => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export interface PackLimits {
  /** Unpacked bytes, headers and padding included. */
  bytes: number;
  entries: number;
}

/** Security: tar's gzip support, counted and used on every pack. Tar would otherwise use its own, uncounted, on whatever
 * starts as gzip. So a pack is unpacked once, and one packed twice is no tar file. */
const counted = (gzip: Codec, maxBytes: number): Codec => ({
  ...gzip,
  detect: () => true,
  decompress: () => {
    const { readable, writable } = gzip.decompress();
    let bytes = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error("the pack unpacks to more than its listing says");
        controller.enqueue(chunk);
      },
    });
    return { writable, readable: readable.pipeThrough(counter) };
  },
});

/** The `wanted` files (by repository path) that the pack holds unchanged. Rejects a pack that is broken or passes `limits`,
 * at the chunk that does. Security: only the first plain file of a wanted path and size is read, and given when its git blob
 * hash is the wanted one; links, odd names, repeats and altered files are passed over. */
export async function filesInPack(
  packed: AsyncIterable<Uint8Array>,
  wanted: ReadonlyMap<string, { sha: string; size: number }>,
  limits: PackLimits,
): Promise<Map<string, Buffer>> {
  const { entries, gzip } = await import("tar");
  const files = new Map<string, Buffer>();
  const missing = new Map(wanted);
  let read = 0;
  for await (const entry of entries(packed, { strict: true, codecs: [counted(gzip, limits.bytes)], maxDecompressionRatio: Infinity })) {
    if (++read > limits.entries) throw new Error("the pack holds more entries than its listing says");
    // GitHub puts everything in one folder named after the repository and commit.
    const path = entry.path.slice(entry.path.indexOf("/") + 1);
    const file = entry.type === "File" ? missing.get(path) : undefined;
    if (!file || entry.size !== file.size) continue;
    missing.delete(path);
    const content = Buffer.from(await entry.arrayBuffer());
    if (gitBlobSha(content) === file.sha) files.set(path, content);
  }
  return files;
}
