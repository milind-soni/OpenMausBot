// A turn owns this endpoint, not the model. Names select pinned approved snapshots;
// neither a name nor a reference can introduce filesystem authority.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { canUseMcpServer, allowsTool } from "../../shared/tool-scope.ts";
import { parseSkillMd } from "../../shared/skill-md.ts";
import type { SendTurnInput } from "../contracts.ts";
import { directoryEntryState } from "../skill-storage.ts";
import { skillFilePathProblem, skillFileText } from "../skill-folder.ts";
import { stageAntigravitySkills, stagedSkillMatches, type StagedSkillSnapshot } from "./antigravity-skills.ts";

export const SKILL_READER_SERVER = "approved_skills";
export const SKILL_READ_TOOL = {
  name: "read_skill",
  description: "Read a skill selected for this turn by its exact advertised name. Optional file reads a relative reference within that same approved skill. Unknown names never resolve to paths.",
  inputSchema: { type: "object", properties: { name: { type: "string" }, file: { type: "string", description: "Approved relative reference, otherwise SKILL.md" } }, required: ["name"], additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};
const FIELDS = ["text", "system", "systemStable", "systemVolatile", "recoveryText"] as const;
const VALID_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*@[a-f0-9]{12}$/;

export function approvedSkillCatalog(snapshots: readonly StagedSkillSnapshot[], profile: string) {
  const entries = new Map<string, StagedSkillSnapshot>();
  const root = realpathSync.native(profile);
  for (const snapshot of snapshots) {
    const parsed = parseSkillMd(snapshot.files.find(file => file.path === "SKILL.md")!.content.toString("utf8"));
    const name = "error" in parsed ? "skill" : parsed.name;
    // Managed revisions share an identity across content updates. Different origins never share an ID.
    const origin = snapshot.source.replace(/([\\/]\.revisions)[\\/][a-f0-9]{64}([\\/]SKILL\.md)$/, "$1$2");
    const id = name + "@" + createHash("sha256").update(origin).digest("hex").slice(0, 12);
    if (entries.has(id)) throw new Error("Selected skill identity is ambiguous; no reader was mounted.");
    // Own the approved bytes; no later read returns bytes supplied by a mutated filesystem.
    entries.set(id, { ...snapshot, files: snapshot.files.map(file => ({ ...file, content: Buffer.from(file.content) })) });
  }
  return {
    entries,
    read(args: unknown): string {
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("read_skill expects an object with an exact advertised name.");
      const input = args as Record<string, unknown>;
      if (Object.keys(input).some(key => key !== "name" && key !== "file") || typeof input.name !== "string" || !VALID_ID.test(input.name)) {
        throw new Error("Invalid skill name; use an exact advertised qualified name, never a path.");
      }
      const entry = entries.get(input.name);
      if (!entry) throw new Error("Unknown or unselected skill name for this turn. Use the current advertised catalog.");
      const file = input.file === undefined ? "SKILL.md" : input.file;
      if (typeof file !== "string" || skillFilePathProblem(file)) throw new Error("Invalid skill reference; use an approved relative file within this skill.");
      const selected = entry.files.find(one => one.path === file);
      if (!selected) throw new Error("Reference is not in this approved skill snapshot.");
      try {
        if (directoryEntryState(profile) !== "directory" || realpathSync.native(profile) !== root
          || directoryEntryState(join(root, "antigravity-acp")) !== "directory"
          || directoryEntryState(join(root, "antigravity-acp", "omb-skills")) !== "directory"
          || !stagedSkillMatches(entry.target, entry.files.map(one => one.path), entry.hash)) throw new Error("changed");
      } catch { throw new Error("Approved skill snapshot changed or is unavailable; no content returned."); }
      const text = skillFileText(selected.content);
      if (text === null) throw new Error("Approved reference is not a text file.");
      return text;
    },
  };
}

/** Existing MCP mounting, scope gates and budgets still apply. A new endpoint rotates native MCP registration;
 * completion/failed setup/disposal closes it, so an old session cannot retain a revoked turn's reader. */
export async function namedAntigravitySkills(turn: SendTurnInput, profile: string): Promise<{ turn: SendTurnInput; close(): void }> {
  const snapshots: StagedSkillSnapshot[] = [];
  const staged = stageAntigravitySkills(turn, profile, snapshot => snapshots.push(snapshot));
  if (!snapshots.length || !canUseMcpServer(turn.toolScope, SKILL_READER_SERVER)
    || !allowsTool(turn.toolScope, { kind: "mcp", server: SKILL_READER_SERVER, name: SKILL_READ_TOOL.name })) return { turn: staged, close() {} };
  if (turn.integrations?.custom?.[SKILL_READER_SERVER]) throw new Error("Reserved approved skill reader name is already mounted.");
  const catalog = approvedSkillCatalog(snapshots, profile);
  const token = randomBytes(32).toString("hex");
  let closed = false;
  const server = createServer(async (request, response) => {
    if (closed || request.headers.authorization !== `Bearer ${token}`) { response.writeHead(403).end(); return; }
    if (request.method !== "POST" || request.url !== "/skills") { response.writeHead(405).end(); return; }
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 16_384) { response.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      if (closed) { response.writeHead(403).end(); return; }
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid MCP request");
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      let result: unknown;
      let error: unknown;
      if (message.method === "initialize") result = { protocolVersion: message.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: SKILL_READER_SERVER, version: "1" } };
      else if (message.method === "ping") result = {};
      else if (message.method === "tools/list") result = { tools: [SKILL_READ_TOOL] };
      else if (message.method === "tools/call") {
        try {
          if (message.params?.name !== SKILL_READ_TOOL.name) throw new Error("Unknown skill reader tool.");
          result = { content: [{ type: "text", text: catalog.read(message.params.arguments) }] };
        } catch (failure) { result = { content: [{ type: "text", text: (failure as Error).message }], isError: true }; }
      } else error = { code: -32601, message: "Unknown skill reader method." };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(error ? { error } : { result }) }));
    } catch { response.writeHead(400).end(); }
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  server.unref();
  const port = (server.address() as { port: number }).port;
  const close = () => { closed = true; server.closeAllConnections(); server.close(); catalog.entries.clear(); };
  for (const [id, entry] of catalog.entries) {
    for (const field of FIELDS) {
      if (staged[field] !== undefined) staged[field] = staged[field]!.replaceAll(JSON.stringify(join(entry.target, "SKILL.md")), `read_skill({"name":${JSON.stringify(id)}})`);
    }
  }
  const guidance = "\n\nApproved skill reader: use approved_skills.read_skill with an object {name: exact advertised qualified name}; do not transcribe or infer filesystem paths. Names select only this turn's approved skills. Use {name, file: relative reference} for text assets within the same skill. Unknown/unselected names fail; do not retry via another reader. For integration instructions use declared schemas and documented tools/resources; never invent mcp/.../instructions.md paths.\nSelected skill names: " + [...catalog.entries.keys()].map(id => JSON.stringify(id)).join(", ");
  // Each possible rebuilt prompt gets the same contract; no global persona or persisted rules change.
  staged.text += guidance;
  if (staged.recoveryText !== undefined) staged.recoveryText += guidance;
  staged.integrations = { ...staged.integrations, custom: { ...staged.integrations?.custom, [SKILL_READER_SERVER]: { type: "http", url: `http://127.0.0.1:${port}/skills`, headers: { Authorization: `Bearer ${token}` } } } };
  return { turn: staged, close };
}
