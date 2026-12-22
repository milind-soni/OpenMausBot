// Reads newline-delimited JSON-RPC, the MCP stdio framing, splitting only on "\n". node:readline also ends a line at
// U+2028 and U+2029, which JSON.stringify leaves unescaped inside strings, so it cuts such a frame into two halves
// that both fail JSON.parse. node:string_decoder's DecodeData aborts the process (SIGABRT) when its incomplete-character
// state is inconsistent (Node 24.22); TextDecoder replaces those bytes.
import type { Readable } from "node:stream";

export function readStdioLines(input: Readable, onLine: (line: string) => void, onClose?: () => void): { close(): void } {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  // The pieces of a line not yet ended, joined only once its newline arrives: searching an appended string makes V8
  // flatten and rescan all of it, which on a frame of tens of MB in 64 KiB chunks takes seconds to minutes.
  let pieces: string[] = [];
  // What a throwing handler left of a chunk, newlines and all, read again before the next one.
  let carried = "";
  let open = true;
  const deliver = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  const take = (chunk: string) => {
    const text = carried ? carried + chunk : chunk;
    carried = "";
    let start = 0, done = false;
    try {
      for (let newline = text.indexOf("\n"); open && newline !== -1; newline = text.indexOf("\n", start)) {
        const tail = text.slice(start, newline);
        const line = pieces.length ? pieces.join("") + tail : tail;
        pieces = [];
        start = newline + 1;
        deliver(line);
      }
      done = true;
    } finally {
      if (open && start < text.length) {
        if (done) pieces.push(start ? text.slice(start) : text);
        else carried = text.slice(start);
      }
    }
  };
  const onData = (chunk: Buffer | string) => take(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
  const onEnd = () => {
    take(decoder.decode());
    const last = carried + pieces.join("");
    if (open && last) deliver(last);
    close();
  };
  function close() {
    if (!open) return;
    open = false;
    pieces = [];
    carried = "";
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
    onClose?.();
  }
  input.on("data", onData);
  input.on("end", onEnd);
  return { close };
}
