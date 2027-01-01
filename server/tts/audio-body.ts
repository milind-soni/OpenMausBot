/** The most audio this server holds in memory for one answer. A provider's body is untrusted, and its
 * content-length is too (server/headless/export.ts:114 says so for the same reason), so the cap is counted on the
 * bytes that actually arrive. server/tts/openai.ts has enforced this for its own provider; this is the same rule
 * for the providers that read a whole body at once. */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export class AudioTooLargeError extends Error {
  constructor(what: string, maxBytes = MAX_AUDIO_BYTES) {
    super(`the ${what} was larger than ${Math.round(maxBytes / (1024 * 1024))} MB`);
    this.name = "AudioTooLargeError";
  }
}

/** Every byte of `response`, and no more than `maxBytes` of them: the reader is cancelled as soon as the cap
 * is passed, so a runaway body never becomes a runaway string. */
export async function readAudioBody(response: Response, what = "speech", onChunk?: (chunk: Uint8Array) => void, maxBytes = MAX_AUDIO_BYTES): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AudioTooLargeError(what, maxBytes);
    }
    chunks.push(value);
    onChunk?.(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return bytes;
}
