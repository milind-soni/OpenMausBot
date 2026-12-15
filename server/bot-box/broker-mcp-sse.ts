import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const MAX_ENDPOINT_EVENT_BYTES = 64 * 1024;
export const MCP_SSE_POST_PREFIX = "/.mcp-sse/";

/** Why the broker refused a legacy SSE server's announced POST address. Nothing has been sent to that address. */
export class McpSseEndpointError extends Error {}

/** Legacy MCP announces a POST address in its opening SSE event. A brokered client needs an address below its
 * own grant; only the server's same-origin announcement may choose the corresponding upstream destination.
 * Everything before the announcement is held until it is checked, so a refusal can still answer with an HTTP status. */
export function rewriteMcpSseEndpoint(upstream: URL, register: (endpoint: URL) => string): Transform {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let held = "";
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
          if (Buffer.byteLength(held) + Buffer.byteLength(block) > MAX_ENDPOINT_EVENT_BYTES) throw new Error("MCP SSE opening event is too large");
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
          if (event !== "endpoint" || data.length === 0) { held += `${block}\n\n`; continue; }
          const endpoint = checkedEndpoint(data.join("\n").trim(), upstream);
          this.push(`${held}${fields.join("\n")}\ndata: ${register(endpoint)}\n\n`);
          announced = true;
          this.push(buffer);
          held = buffer = "";
          break;
        }
        if (Buffer.byteLength(held) + Buffer.byteLength(buffer) > MAX_ENDPOINT_EVENT_BYTES) throw new Error("MCP SSE opening event is too large");
        done();
      } catch (error) { done(error instanceof Error ? error : new Error("Invalid MCP SSE endpoint")); }
    },
    flush(done: TransformCallback) {
      this.push(held + buffer + decoder.end());
      done();
    },
  });
}

/** The announced address, only when it is on the configured server's own origin (scheme, host and port) and carries
 * no credentials of its own: every POST to it gets the grant's saved headers. */
function checkedEndpoint(address: string, upstream: URL): URL {
  if (!address) throw new McpSseEndpointError("Invalid MCP SSE endpoint: the server announced an empty address");
  let endpoint: URL;
  try { endpoint = new URL(address, upstream); } catch { throw new McpSseEndpointError("Invalid MCP SSE endpoint: the server announced an address that is not a URL"); }
  // A blob: URL reports the origin it wraps, so the scheme is compared on its own as well.
  const announced = endpoint.protocol === upstream.protocol ? endpoint.origin : `a ${endpoint.protocol} address`;
  if (endpoint.protocol !== upstream.protocol || endpoint.origin !== upstream.origin) {
    throw new McpSseEndpointError(`Invalid MCP SSE endpoint: the server announced ${announced}, not its own origin ${upstream.origin}; its saved headers are only sent to ${upstream.origin}`);
  }
  if (endpoint.username || endpoint.password) throw new McpSseEndpointError("Invalid MCP SSE endpoint: the announced address carries credentials of its own");
  return endpoint;
}
