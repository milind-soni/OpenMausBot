// Reads newline-delimited JSON-RPC, the MCP stdio framing, splitting only on "\n". node:readline also ends a line at
// U+2028 and U+2029, which JSON.stringify leaves unescaped inside strings, so it cuts such a frame into two halves
// that both fail JSON.parse. node:string_decoder's DecodeData aborts the process (SIGABRT) when its incomplete-character
// state is inconsistent (Node 24.22); TextDecoder replaces those bytes.
import type { Readable } from "node:stream";

export function readStdioLines(input: Readable, onLine: (line: string) => void, onClose?: () => void): { close(): void } {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let rest = "";
  let scanned = 0;
  let open = true;
  const deliver = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  const take = (text: string) => {
    rest += text;
    for (let newline = rest.indexOf("\n", scanned); open && newline !== -1; newline = rest.indexOf("\n")) {
      const line = rest.slice(0, newline);
      rest = rest.slice(newline + 1);
      scanned = 0;
      deliver(line);
    }
    scanned = rest.length;
  };
  const onData = (chunk: Buffer | string) => take(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
  const onEnd = () => {
    take(decoder.decode());
    if (open && rest) deliver(rest);
    close();
  };
  function close() {
    if (!open) return;
    open = false;
    rest = "";
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
    onClose?.();
  }
  input.on("data", onData);
  input.on("end", onEnd);
  return { close };
}
