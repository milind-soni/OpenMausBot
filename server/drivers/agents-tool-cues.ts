export const TOOL_CUES_MAX_BYTES = 640;

const HEADING = "\nCall unasked when a request fits (ToolSearch loads by name):";
const USE_FOR = /^Use for ([^.\n]{1,160})\./;

export function toolCues(tools: readonly { name: string; description?: string }[]): string {
  let block = "";
  for (const tool of tools) {
    const use = USE_FOR.exec(tool.description ?? "")?.[1];
    if (!use) continue;
    const next = `${block || HEADING}\n${tool.name}: ${use}.`;
    if (Buffer.byteLength(next, "utf8") > TOOL_CUES_MAX_BYTES) break;
    block = next;
  }
  return block;
}
