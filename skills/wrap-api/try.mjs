// Talk to an MCP server over stdio the way MausBot will, before it is added:
//   node try.mjs <server.mjs>                     lists its tools
//   node try.mjs <server.mjs> <tool> '<json args>'  calls one and prints the answer (exit 1 if the tool failed)
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Longer than one proxied call can take: 30 s to connect plus 30 s for the answer.
const TIMEOUT_MS = 70_000;

export function tryServer(server, tool, args = {}, env = process.env) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [server], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const waiting = new Map();
    const finish = (error, value) => {
      clearTimeout(timer);
      child.kill();
      if (error) fail(error); else done(value);
    };
    const timer = setTimeout(() => finish(new Error(`no answer in ${TIMEOUT_MS / 1000} seconds${stderr ? `; it printed: ${stderr.trim().slice(-800)}` : ""}`)), TIMEOUT_MS);
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => finish(new Error(`the server stopped (exit ${code})${stderr ? `: ${stderr.trim().slice(-800)}` : ""}`)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return finish(new Error(`the server printed something that is not a protocol message: ${line.slice(0, 200)}`));
      }
      waiting.get(message.id)?.(message);
    });
    let next = 0;
    const ask = (method, params) => new Promise((answered) => {
      const id = (next += 1);
      waiting.set(id, answered);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    (async () => {
      const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wrap-api try", version: "1" } });
      if (hello.error) return finish(new Error(`initialize failed: ${hello.error.message}`));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const reply = tool ? await ask("tools/call", { name: tool, arguments: args }) : await ask("tools/list", {});
      if (reply.error) return finish(new Error(reply.error.message));
      finish(null, reply.result);
    })().catch((error) => finish(error));
  });
}

const startedAs = (() => {
  try {
    return realpathSync(process.argv[1] ?? "");
  } catch {
    return "";
  }
})();
if (startedAs === realpathSync(fileURLToPath(import.meta.url))) {
  const [server, tool, json] = process.argv.slice(2);
  if (!server) {
    console.error("usage: node try.mjs <server.mjs> [tool] ['<json args>']");
    process.exit(2);
  }
  try {
    const result = await tryServer(server, tool, json ? JSON.parse(json) : {});
    if (!tool) {
      for (const each of result.tools) console.log(`${each.name}(${(each.inputSchema?.required ?? []).join(", ")}): ${each.description}`);
    } else {
      const text = result.content?.map((part) => part.text ?? "").join("\n") ?? "";
      console.log(result.isError ? `TOOL FAILED: ${text}` : text);
      if (result.isError) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`FAILED: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
