import { ChatProtocolError } from "./openai-chat-protocol.ts";

/** A decoded provider stream's complete SSE events. A CRLF pair may straddle reads. */
export class SseFrames {
  private buffer = "";
  private afterCr = false;
  private readonly maxChars: number;
  constructor(maxChars: number) { this.maxChars = maxChars; }

  /** The unfinished event, for providers that close after their final JSON without a blank line. */
  get tail(): string { return this.buffer; }

  push(chunk: string): string[] {
    if (!chunk) return [];
    const start = this.afterCr && chunk.startsWith("\n") ? 1 : 0;
    this.afterCr = chunk.endsWith("\r");
    this.buffer += chunk.slice(start).replace(/\r\n?/g, "\n");
    if (this.buffer.length > this.maxChars) throw new ChatProtocolError("provider stream frame exceeded the size limit");
    const frames = this.buffer.split("\n\n");
    this.buffer = frames.pop()!;
    return frames;
  }
}

/** SSE joins an event's data fields with newlines; comments and event metadata are not JSON. */
export function sseFrameData(frame: string): string | undefined {
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line === "data") data.push("");
    else if (line.startsWith("data:")) {
      const value = line.slice(5);
      data.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  return data.length ? data.join("\n").trim() : undefined;
}
