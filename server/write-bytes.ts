export interface ByteStream {
  write(chunk: Uint8Array): boolean;
}

/** Writes to a reply whose writer waits for 'drain' once this returns false. Always as bytes: Node counts a string on a
 * chunked reply in bytes and on its socket in characters, so for enough text outside ASCII `write` asks for a wait that
 * the socket never ends. */
export const writeBytes = (stream: ByteStream, data: string | Uint8Array): boolean =>
  stream.write(typeof data === "string" ? Buffer.from(data) : data);
