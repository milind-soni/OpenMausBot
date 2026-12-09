import { isDirectoryTool, type CatalogTool } from "./mcp-directory.ts";

export const CODE_TOOL_NAME = "run_mcp_code";
export const CODE_TOOL = {
  name: CODE_TOOL_NAME,
  description: "Run JavaScript using mcp.listServers(), mcp.searchTools(query), and mcp.call(server, tool, args). Only read-only tools may run here; call other tools directly for approval.",
  inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
};

export function codeToolReadOnly(tool: CatalogTool): boolean {
  const annotations = tool.annotations;
  return !isDirectoryTool(tool.name) && annotations !== null && typeof annotations === "object" && !Array.isArray(annotations)
    && (annotations as Record<string, unknown>).readOnlyHint === true;
}
