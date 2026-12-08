// Node 24.22's `StringDecoder::DecodeData` aborts the process (SIGABRT) when its four-byte
// incomplete-character state is inconsistent. Grok Build decodes the prompt and the SDK decodes
// tool output with that class, so the prompt never returns a result. This stands in for the utf8
// and utf16le decoders and leaves every other encoding on Node's own.
import { createRequire } from "node:module";
import { StringDecoder as NodeStringDecoder } from "node:string_decoder";

type Bytes = Buffer | Uint8Array;

function asBuffer(chunk: Bytes): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/** High byte of a little-endian code unit: 0xD8–0xDB is a surrogate that still needs its pair. */
function highSurrogateTail(data: Buffer): boolean {
  return data.length >= 2 && data.length % 2 === 0 && (data[data.length - 1]! & 0xFC) === 0xD8;
}

export class StringDecoder {
  readonly encoding: string;
  #utf8: TextDecoder | null = null;
  #utf16: Buffer = Buffer.alloc(0);
  #utf16Mode = false;
  #native: NodeStringDecoder | null = null;

  constructor(encoding?: string) {
    const name = `${encoding ?? "utf8"}`.toLowerCase();
    if (name === "utf8" || name === "utf-8") {
      this.encoding = "utf8";
      this.#utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
    } else if (name === "utf16le" || name === "ucs2" || name === "utf-16le") {
      this.encoding = "utf16le";
      this.#utf16Mode = true;
    } else {
      this.encoding = name;
      this.#native = new NodeStringDecoder(encoding as BufferEncoding);
    }
  }

  write(chunk: string | Bytes): string {
    if (typeof chunk === "string") return chunk;
    if (this.#utf8) return this.#utf8.decode(asBuffer(chunk), { stream: true });
    if (this.#utf16Mode) return this.#writeUtf16(asBuffer(chunk), false);
    return this.#native!.write(chunk);
  }

  end(chunk?: string | Bytes): string {
    const head = chunk === undefined ? "" : this.write(chunk);
    if (this.#utf8) return head + this.#utf8.decode();
    if (this.#utf16Mode) return head + this.#writeUtf16(Buffer.alloc(0), true);
    return head + this.#native!.end();
  }

  #writeUtf16(chunk: Buffer, flush: boolean): string {
    const data = this.#utf16.length === 0 ? chunk : Buffer.concat([this.#utf16, chunk]);
    this.#utf16 = Buffer.alloc(0);
    if (!flush && data.length === 0) return "";
    let end = data.length;
    if (!flush && end % 2 === 1) {
      this.#utf16 = Buffer.from(data.subarray(end - 1));
      end -= 1;
    } else if (!flush && highSurrogateTail(data)) {
      this.#utf16 = Buffer.from(data.subarray(end - 2));
      end -= 2;
    }
    if (flush && end === 1) return "";
    if (end === 0) return "";
    // Code units, including a surrogate whose pair never arrived: Node's decoder keeps it.
    return data.toString("utf16le", 0, end);
  }
}

/** `require("node:string_decoder")` in this process, including the SDK loaded afterwards. */
export function installStringDecoder(): void {
  const req = createRequire(import.meta.url);
  for (const name of ["node:string_decoder", "string_decoder"]) {
    const mod = req(name) as { StringDecoder: unknown };
    mod.StringDecoder = StringDecoder;
  }
}
