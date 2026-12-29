// The files of a GitHub repository out of its packed download, read as it comes in and never unpacked to disk.
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export const gitBlobSha = (bytes: Uint8Array): string => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export interface PackLimits {
  /** Unpacked bytes, headers and padding included. */
  bytes: number;
  entries: number;
}

async function* unpacked(packed: AsyncIterable<Uint8Array>, maxBytes: number): AsyncGenerator<Uint8Array> {
  const gunzip = createGunzip();
  // A failure destroys `gunzip` with it, so the loop below throws it too.
  pipeline(packed, gunzip).catch(() => {});
  let bytes = 0;
  for await (const chunk of gunzip as AsyncIterable<Uint8Array>) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("the pack unpacks to more than its listing says");
    yield chunk;
  }
}

/** The `wanted` files (by repository path) that the pack holds unchanged. Rejects a pack that is broken or passes `limits`,
 * at the chunk that does. Security: only the first plain file of a wanted path and size is read, and given when its git blob
 * hash is the wanted one; links, odd names, repeats and altered files are passed over. */
export async function filesInPack(
  packed: AsyncIterable<Uint8Array>,
  wanted: ReadonlyMap<string, { sha: string; size: number }>,
  limits: PackLimits,
): Promise<Map<string, Buffer>> {
  const { entries } = await import("tar");
  const files = new Map<string, Buffer>();
  const missing = new Map(wanted);
  let read = 0;
  for await (const entry of entries(unpacked(packed, limits.bytes), { strict: true })) {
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
