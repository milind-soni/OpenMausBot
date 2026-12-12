import { ChatProtocolError } from "./openai-chat-protocol.ts";

/** A `data:` field's value, or undefined for any other line. */
function dataField(line: string): string | undefined {
  if (line === "data") return "";
  if (!line.startsWith("data:")) return undefined;
  const value = line.slice(5);
  return value.startsWith(" ") ? value.slice(1) : value;
}

function isJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** A decoded provider stream's SSE events. A blank line ends an event, and an event's data fields join with newlines
 * (one JSON value may span several `data:` lines). Some providers and proxies end each `data:` line with a single
 * newline and never send a blank line, so an event also ends as soon as its joined data is a complete JSON value or
 * `[DONE]`, and an event whose joined data is not JSON is given out one line at a time, as the readers took it before.
 * A CRLF pair may straddle reads. */
export class SseFrames {
  private partial = "";
  private lines: string[] = [];
  private data: string[] = [];
  private held = 0;
  private afterCr = false;
  private readonly maxChars: number;
  constructor(maxChars: number) { this.maxChars = maxChars; }

  /** Text read but not given out yet, for the caller's end-of-stream policy (a provider that closes after its final
   * JSON without a blank line, or answers with a plain JSON body). */
  get tail(): string { return this.lines.map((line) => `${line}\n`).join("") + this.partial; }

  push(chunk: string): string[] {
    if (!chunk) return [];
    const start = this.afterCr && chunk.startsWith("\n") ? 1 : 0;
    this.afterCr = chunk.endsWith("\r");
    const lines = (this.partial + chunk.slice(start).replace(/\r\n?/g, "\n")).split("\n");
    this.partial = lines.pop()!;
    const frames: string[] = [];
    for (const line of lines) this.line(line, frames);
    if (this.held + this.partial.length > this.maxChars) throw new ChatProtocolError("provider stream frame exceeded the size limit");
    return frames;
  }

  /** The stream closed: the held event, its unfinished last line included, by the same rules as a blank line. */
  end(): string[] {
    const frames: string[] = [];
    if (this.partial) this.line(this.partial, frames);
    this.partial = "";
    this.flush(frames);
    return frames;
  }

  private line(raw: string, frames: string[]): void {
    const line = raw.trimStart();
    if (!line.trim()) { this.flush(frames); return; }
    const value = dataField(line);
    // A leading empty data field adds nothing to the event (a keepalive on some proxies).
    if (value !== undefined && !this.data.length && !value.trim()) return;
    // `[DONE]` is never part of a JSON value: whatever is held before it was its own event.
    if (value?.trim() === "[DONE]") this.flush(frames);
    this.lines.push(line);
    this.held += line.length + 1;
    if (this.held > this.maxChars) throw new ChatProtocolError("provider stream frame exceeded the size limit");
    // A provider's `error:` line (llama.cpp) is read when it arrives, not when a blank line follows it.
    if (line.startsWith("error:")) {
      this.lines.pop();
      this.flush(frames);
      frames.push(line);
      this.reset();
      return;
    }
    if (value === undefined) return;
    this.data.push(value);
    const joined = this.data.join("\n").trim();
    // A complete value ends the event now. So does a first line that cannot open a multi-line JSON value.
    if (joined === "[DONE]" || (this.data.length === 1 && !/^[[{]/.test(joined)) || (/[\]}]$/.test(joined) && isJson(joined))) {
      frames.push(this.lines.join("\n"));
      this.reset();
    }
  }

  private flush(frames: string[]): void {
    if (!this.lines.length) return;
    // Lines that do not join into one JSON value were separate events whose blank lines were left out.
    if (this.data.length > 1 && !isJson(this.data.join("\n").trim())) frames.push(...this.lines.filter((line) => dataField(line)?.trim() !== ""));
    else frames.push(this.lines.join("\n"));
    this.reset();
  }

  private reset(): void {
    this.lines = [];
    this.data = [];
    this.held = 0;
  }
}

/** SSE joins an event's data fields with newlines; comments and event metadata are not JSON. */
export function sseFrameData(frame: string): string | undefined {
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    const value = dataField(line);
    if (value !== undefined) data.push(value);
  }
  return data.length ? data.join("\n").trim() : undefined;
}
