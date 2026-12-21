// ACP's client file methods (fs/read_text_file, fs/write_text_file), answered inside the turn's folder.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveAcpClientPath } from "./client-path.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

export function clientFileAccess(value: boolean | { read?: boolean; write?: boolean } | undefined): { read: boolean; write: boolean } {
  if (value === true) return { read: true, write: true };
  const configured = typeof value === "object" ? value : null;
  return { read: configured?.read === true, write: configured?.write === true };
}

export async function answerClientFileRequest(msg: any, context: {
  send: (obj: unknown) => void;
  cwd: string;
  read: boolean;
  write: boolean;
  /** Server-owned directories a read may also reach; writes stay inside `cwd`. */
  readRoots: () => readonly string[] | undefined;
}): Promise<void> {
  const { send } = context;
  try {
    const reading = msg.method === "fs/read_text_file";
    if (reading ? !context.read : !context.write) throw new Error(reading ? "Client file reads are disabled." : "Client file writes are disabled.");
    const params = msg.params ?? {};
    const path = await resolveAcpClientPath(params.path, context.cwd, reading ? context.readRoots() : undefined);
    if (reading) {
      const info = await stat(path);
      if (!info.isFile() || info.size > CLIENT_FILE_MAX_BYTES) {
        throw new Error(`ACP can only read text files under ${CLIENT_FILE_MAX_BYTES} bytes.`);
      }
      const content = await readFile(path, "utf8");
      if (params.line == null && params.limit == null) {
        send({ jsonrpc: "2.0", id: msg.id, result: { content } });
        return;
      }
      const line = typeof params.line === "number" && Number.isInteger(params.line) && params.line > 0 ? params.line : 1;
      const limit = typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 0 ? params.limit : undefined;
      const lines = content.split("\n");
      const start = line - 1;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: lines.slice(start, limit === undefined ? undefined : start + limit).join("\n") },
      });
      return;
    }
    if (typeof params.content !== "string" || Buffer.byteLength(params.content) > CLIENT_FILE_MAX_BYTES) {
      throw new Error(`ACP can only write text files under ${CLIENT_FILE_MAX_BYTES} bytes.`);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, params.content, "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: error instanceof Error ? error.message : String(error) },
    });
  }
}
