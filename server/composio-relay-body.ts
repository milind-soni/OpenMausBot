/** The most a relayed Connected-app answer may hold in memory. */
export const MAX_RELAY_RESPONSE_BYTES = 20 * 1024 * 1024;

export class RelayResponseTooLarge extends Error {}

/** The cap has to bite while the body arrives, not after it is in memory: a chunked response, or one whose
 * content-length understates the body, would otherwise allocate without bound before the size is known. Past the
 * cap the reader is cancelled, so the upstream body does not stay open until the request's timeout. */
export async function readRelayBody(response: Response): Promise<Uint8Array> {
  const tooLarge = () => new RelayResponseTooLarge("Connected-app response exceeded 20 MB");
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_RELAY_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RELAY_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}
