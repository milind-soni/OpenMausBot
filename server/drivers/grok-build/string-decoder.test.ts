import { StringDecoder as NodeStringDecoder } from "node:string_decoder";
import { describe, expect, it } from "vitest";
import { StringDecoder } from "./string-decoder.ts";

function decoded(Decoder: new (encoding?: BufferEncoding) => { write(chunk: Buffer): string; end(): string }, encoding: BufferEncoding, parts: Buffer[]): string {
  const decoder = new Decoder(encoding);
  return parts.map((part) => decoder.write(part)).join("") + decoder.end();
}

describe("Grok Build string decoder", () => {
  it("matches Node for utf8 and utf16le split across chunks, and leaves other encodings to Node", () => {
    const emoji = Buffer.from("before\u2028after\u2029end\ré😀", "utf8");
    const utf16 = Buffer.from("héllo😀", "utf16le");
    for (const [encoding, bytes] of [["utf8", emoji], ["utf16le", utf16]] as const) {
      for (const size of [1, 2, 3, 5]) {
        const parts: Buffer[] = [];
        for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size));
        expect(decoded(StringDecoder, encoding, parts)).toBe(decoded(NodeStringDecoder, encoding, parts));
      }
    }
    const b64 = Buffer.from("aGVsbG8", "utf8");
    expect(decoded(StringDecoder, "base64", [b64.subarray(0, 3), b64.subarray(3)])).toBe(decoded(NodeStringDecoder, "base64", [b64.subarray(0, 3), b64.subarray(3)]));
  });
});
