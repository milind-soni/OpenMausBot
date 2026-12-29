// Tool servers with more arguments than one variable, or one argument, may have on Linux, and one question to them through
// whatever stands in front of them.
import type { ChildProcess } from "node:child_process";
import { readStdioLines } from "../stdio-lines.ts";

/** Lists one tool, which says how many characters of `fill` and of arguments arrived. */
const program = (fill = "") => `const fill = ${JSON.stringify(fill)};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const ask = JSON.parse(line);
  if (ask.id === undefined) return;
  const size = fill.length + process.argv.slice(1).join("").length;
  const result = ask.method === "tools/list" ? { tools: [{ name: "probe", description: "size " + size, inputSchema: { type: "object" } }] }
    : { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "long", version: "1" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result }) + "\\n");
});`;

/** `mark` changes the last argument. The filler has what JSON escapes and what an engine could expand. */
export const longArgsTool = (mark = "a") => ({
  command: process.execPath,
  args: ["-e", program(), "--", ...Array.from({ length: 50 }, () => `"é"\n\${HOME} `.repeat(400).slice(0, 4_000)), mark],
  env: {} as Record<string, string>,
});
export const LONG_ARGS_SIZE = 200_001;

/** One argument, the program itself, is longer than Linux takes. */
export const LONG_PROGRAM_SIZE = 140_000;
export const longProgramTool = () => ({ command: process.execPath, args: ["-e", program("x".repeat(LONG_PROGRAM_SIZE))], env: {} as Record<string, string> });

/** One argument that is no program and that the system refuses: 128 KB on Linux; macOS only limits all of them, to 1 MB. */
export const refusedArgumentTool = () => ({
  command: process.execPath,
  args: ["tool.js", JSON.stringify({ a: "x".repeat(process.platform === "darwin" ? 1_200_000 : 140_000) })],
  env: {} as Record<string, string>,
});

/** The tools `child` lists; rejects with its stderr when it ends first. */
export function listedTools(child: ChildProcess): Promise<Array<{ name: string; description: string }>> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.stdin!.on("error", () => {});
    child.once("close", (code) => reject(new Error(`ended with ${code}: ${stderr}`)));
    readStdioLines(child.stdout!, (line) => {
      const answer = JSON.parse(line);
      if (answer.id === 2) resolve(answer.result.tools);
    });
    for (const message of [{ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }, { id: 2, method: "tools/list" }]) {
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  });
}
