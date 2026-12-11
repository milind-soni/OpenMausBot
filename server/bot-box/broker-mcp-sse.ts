import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const MAX_ENDPOINT_EVENT_BYTES = 64 * 1024;
export const MCP_SSE_POST_PREFIX = "/.mcp-sse/";

/** Legacy MCP announces a POST address in its opening SSE event. A brokered client needs an address below its
 * own grant; only the server's same-origin announcement may choose the corresponding upstream destination. */
export function rewriteMcpSseEndpoint(upstream: URL, register: (endpoint: URL) => string): Transform {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let afterCr = false;
  let first = true;
  let announced = false;
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
      try {
        let text = decoder.write(chunk);
        if (text && first) { first = false; text = text.replace(/^\uFEFF/, ""); }
        if (text) {
          const start = afterCr && text.startsWith("\n") ? 1 : 0;
          afterCr = text.endsWith("\r");
          text = text.slice(start).replace(/\r\n?/g, "\n");
        }
        if (announced) { this.push(text); done(); return; }
        buffer += text;
        let separator: number;
        while ((separator = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, separator);
          if (Buffer.byteLength(block) > MAX_ENDPOINT_EVENT_BYTES) throw new Error("MCP SSE opening event is too large");
          buffer = buffer.slice(separator + 2);
          let event = "message";
          const data: string[] = [];
          const fields: string[] = [];
          for (const line of block.split("\n")) {
            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
            if (field === "event") event = value;
            if (field === "data") data.push(value); else fields.push(line);
          }
          if (event !== "endpoint" || data.length === 0) { this.push(`${block}\n\n`); continue; }
          const address = data.join("\n").trim();
          const endpoint = new URL(address, upstream);
          if (!address || endpoint.origin !== upstream.origin || endpoint.username || endpoint.password) {
            throw new Error("Invalid MCP SSE endpoint");
          }
          this.push(`${fields.join("\n")}\ndata: ${register(endpoint)}\n\n`);
          announced = true;
          this.push(buffer);
          buffer = "";
          break;
        }
        if (Buffer.byteLength(buffer) > MAX_ENDPOINT_EVENT_BYTES) throw new Error("MCP SSE opening event is too large");
        done();
      } catch (error) { done(error instanceof Error ? error : new Error("Invalid MCP SSE endpoint")); }
    },
    flush(done: TransformCallback) {
      this.push(buffer + decoder.end());
      done();
    },
  });
}
