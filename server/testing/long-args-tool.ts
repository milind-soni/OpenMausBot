// A tool server whose arguments come to 200,000 characters, and one question to it through whatever stands in front of it.
import type { ChildProcess } from "node:child_process";
import { readStdioLines } from "../stdio-lines.ts";

const PROGRAM = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const ask = JSON.parse(line);
  if (ask.id === undefined) return;
  const size = process.argv.slice(1).join("").length;
  const result = ask.method === "tools/list" ? { tools: [{ name: "probe", description: "size " + size, inputSchema: { type: "object" } }] }
    : { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "long", version: "1" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result }) + "\\n");
});`;

/** `mark` changes the last argument. The filler has what JSON escapes and what an engine could expand. */
export const longArgsTool = (mark = "a") => ({
  command: process.execPath,
  args: ["-e", PROGRAM, "--", ...Array.from({ length: 50 }, () => `"é"\n\${HOME} `.repeat(400).slice(0, 4_000)), mark],
  env: {} as Record<string, string>,
});
export const LONG_ARGS_SIZE = 200_001;

/** The tools `child` lists; rejects with its stderr when it ends first. */
export function listedTools(child: ChildProcess): Promise<Array<{ name: string; description: string }>> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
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
