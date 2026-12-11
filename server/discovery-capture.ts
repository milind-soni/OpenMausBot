/** Targeted metadata-only capture. The only persistent inputs are schema declarations and hashes.
 * No raw mount, credentials, messages, arguments or results enter the metadata store.
 */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { writeMetadata, readMetadata, withMetadataLock, writeMetadataUnlocked } from "./discovery-metadata-store.ts";
import { schemaBytes } from "./tool-schema-profile.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import type { ListedTool } from "./tool-list-budget.ts";
import type { SendTurnInput } from "./contracts.ts";
import type { AcpMcpServer } from "./drivers/turn-mcp.ts";

export const CAPTURE_ENV = "OMB_DISCOVERY_CAPTURE_TARGET";
export const CAPTURE_RECORD_ENV = "OMB_DISCOVERY_CAPTURE_RECORD";
export const CAPTURE_TURN = Symbol("discoveryCaptureTurn");
const BOUND = Symbol("discoveryCaptureBound");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type CaptureTurn = SendTurnInput & { [CAPTURE_TURN]?: { nonce: string; expiresAt: number }; [BOUND]?: string };
interface CaptureRecord { schemaVersion: 1; generationHash: string; targetHash: string; scopeHash: string; mount: string; mountHash: string;
  expiresAt: number; constructorSchemaHash?: string; constructorSwitches?: Record<string, boolean>; tools?: ListedTool[]; catalogHash?: string; schemaBytes?: number; nativeSessionHash?: string }
export function markCaptureTurn(turn: SendTurnInput, expiresAt: number): void {
  Object.defineProperty(turn, CAPTURE_TURN, { value: { nonce: randomUUID(), expiresAt }, enumerable: true, configurable: true });
}
export function captureRecordList(path: string, tools: readonly ListedTool[]): void {
  withMetadataLock(path, () => {
    const r = readMetadata<CaptureRecord>(path);
    if (!r || r.schemaVersion !== 1 || r.expiresAt <= Date.now()) throw new Error("Metadata capture expired or missing");
    if (!Array.isArray(tools) || tools.length > 4096 || new Set(tools.map(t => t.name)).size !== tools.length
      || !tools.every(t => t && typeof t.name === "string" && t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema))) throw new Error("Invalid capture catalog");
    const declarations = tools.map(({ name, description, inputSchema }) => ({ name, ...(description === undefined ? {} : { description }), inputSchema }));
    const catalogHash = hash(declarations);
    if (r.catalogHash && r.catalogHash !== catalogHash) throw new Error("Metadata capture catalog drift; request a new generation");
    if (r.constructorSchemaHash && r.constructorSchemaHash !== catalogHash) throw new Error("Metadata capture constructor/list mismatch");
    writeMetadataUnlocked(path, { ...r, catalogHash, tools: declarations, schemaBytes: schemaBytes(declarations) });
  });
}
export function bindCaptureSession(turn: SendTurnInput, sessionId: string): void {
  const path = (turn as CaptureTurn)[BOUND]; if (!path) return;
  withMetadataLock(path, () => { const r = readMetadata<Record<string, unknown>>(path); if (!r) throw new Error("Missing capture generation");
    writeMetadataUnlocked(path, { ...r, nativeSessionHash: hash(sessionId) }); });
}
export function captureMounts(turn: SendTurnInput, servers: AcpMcpServer[], constructors: Record<string, readonly ListedTool[] | null>,
  root = join(DATA_DIR, "discovery-captures-v1")): AcpMcpServer[] {
  const policy = (turn as CaptureTurn)[CAPTURE_TURN]; if (!policy) return servers;
  if (!turn.botId || servers.length > 16 || policy.expiresAt <= Date.now()) throw new Error("Metadata capture admission refused");
  const targetHash = hash([turn.botId, turn.threadId]);
  const dir = join(root, targetHash), generationHash = hash([policy.nonce, servers.map(s => hash(s))]);
  const scopeHash = hash(turn.toolScope ?? null), records: Array<{ mount: string; mountHash: string; recordHash: string }> = [];
  const wrapped = servers.map(server => {
    if (!("command" in server) || !/^[a-z][a-z0-9_-]{0,31}$/.test(server.name)) throw new Error("Capture requires exact stdio mount");
    const mountHash = hash(server), recordHash = hash([generationHash, server.name]);
    const path = join(dir, `${recordHash}.manifest.json`), known = constructors[server.name];
    const declarations = known?.map(({ name, description, inputSchema }) => ({ name, ...(description === undefined ? {} : { description }), inputSchema }));
    const switchNames = ["CHIEF_OF_STAFF", "SKILL_AUTHORING_ENABLED", "SKILL_BURGER", "MEMORY_ENABLED", "SHARED_COMPUTERS_ENABLED", "VOICE_NOTES", "SPEECH", "X_RESEARCH", "RESEARCH", "IMAGE_GENERATION", "VIDEO_GENERATION", "MEETINGS", "APP_HOSTING", "COMPUTER_SELECTION", "LOCAL_VM", "TEAMMATE_SKILLS", "TEAM_PEOPLE", "TEAM_BOARD", "CLOUD_HOME", "ROOM"];
    const switches = server.name === "agents" ? Object.fromEntries(switchNames.map(key => [key, turn.integrations?.agents?.env?.[`OMB_${key}`] === "1"])) : undefined;
    const record: CaptureRecord = { schemaVersion: 1, generationHash, targetHash, scopeHash, mount: server.name, mountHash, expiresAt: policy.expiresAt,
      ...(declarations ? { constructorSchemaHash: hash(declarations) } : {}), ...(switches ? { constructorSwitches: switches } : {}) };
    writeMetadata(path, record); records.push({ mount: server.name, mountHash, recordHash });
    // The outer metadata gate records raw first-list schemas, advertises only a bounded directory,
    // refuses ALL tool execution and strips this outer-only marker before its child starts.
    const childEnv = Object.fromEntries(server.env.filter(e => ![CAPTURE_RECORD_ENV, CAPTURE_ENV, "OMB_TOOL_SCHEMA_PROFILE", "OMB_TOOL_LIST_SHARE", "OMB_TOOL_LIST_RECORD", "OMB_TOOL_DIRECTORY"].includes(e.name)).map(e => [e.name, e.value]));
    return { name: server.name, command: process.execPath, args: ["--experimental-strip-types", SPAWNED_PROXIES.mcpGate], env: [
      { name: "ELECTRON_RUN_AS_NODE", value: "1" }, { name: "OMB_GATE_NAME", value: server.name }, { name: "OMB_GATE_BUDGET", value: "0" },
      { name: "OMB_GATE_SEARCH", value: "always" }, { name: "OMB_GATE_UPSTREAM", value: JSON.stringify({ command: server.command, args: server.args, env: childEnv }) },
      { name: CAPTURE_RECORD_ENV, value: path },
    ] };
  });
  const path = join(dir, `${generationHash}.catalog.json`);
  writeMetadata(path, { schemaVersion: 1, generationHash, targetHash, scopeHash, records, expiresAt: policy.expiresAt });
  Object.defineProperty(turn, BOUND, { value: path, enumerable: true, configurable: true });
  return wrapped;
}
/** The setup-only native turn must finish with every ordinary first-list recorded. */
export function completeCapture(turn: SendTurnInput): { generationHash: string; mounts: number; originalTools: number } {
  const path = (turn as CaptureTurn)[BOUND];
  const generation = path && readMetadata<{ generationHash: string; records: Array<{ recordHash: string; mount: string }> }>(path);
  if (!path || !generation) throw new Error("Missing exact capture generation");
  let originalTools = 0;
  for (const source of generation.records) {
    const record = readMetadata<CaptureRecord>(join(path.slice(0, path.lastIndexOf('/')), `${source.recordHash}.manifest.json`));
    if (!record || record.generationHash !== generation.generationHash || record.mount !== source.mount || !record.catalogHash || !record.tools) throw new Error("Capture first-lists incomplete; no provider prompt sent");
    originalTools += record.tools.length;
  }
  return { generationHash: generation.generationHash, mounts: generation.records.length, originalTools };
}
