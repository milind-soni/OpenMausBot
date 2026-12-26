import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { readAntigravityChildWork } from "./antigravity-child-work.ts";

const ROOT = "7d40e54d-5977-4239-940b-246cdd81a12b";
const CHILD = "a357bf2720914589dd1ec49f7a816115";
const LAUNCH = { role: "Readme Reader", prompt: "Read README.md and report the marker" };
const scratch: string[] = [];

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const field = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());
const toolCall = (id: string) => proto(field(1, id), field(2, "invoke_subagent"));

function invokeStep(input: { callId: string; launches: Array<typeof LAUNCH>; children: Array<{ id: string; logUri: string }> }) {
  return proto(
    [...varint(1 * 8), ...varint(127)],
    field(5, proto(field(4, toolCall(input.callId)))),
    field(143, proto(
      ...input.launches.map((launch) => field(9, proto(field(1, "research"), field(2, launch.role), field(3, launch.prompt)))),
      ...input.children.map((child) => field(10, proto(field(1, child.id), field(2, child.logUri)))),
    )),
  );
}

function profile(): { directory: string; transcript: string; logUri: string } {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-child-"));
  scratch.push(directory);
  const logs = join(directory, "antigravity-acp", "brain", CHILD, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript.jsonl");
  writeFileSync(transcript, transcriptLines().map((line) => JSON.stringify(line)).join("\n") + "\n");
  return { directory, transcript, logUri: pathToFileURL(transcript).href };
}

function transcriptLines() {
  return [
    { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: `<USER_REQUEST>${LAUNCH.prompt}</USER_REQUEST>` },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "view_file", args: { AbsolutePath: '"/project/README.md"' } }] },
    { step_index: 2, type: "VIEW_FILE", status: "DONE", content: "2: child read marker 4242" },
    { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "marker 4242 found" },
  ];
}

function legacyDatabase(directory: string, step: Uint8Array = invokeStep({
  callId: "call-1",
  launches: [LAUNCH],
  children: [{ id: CHILD, logUri: pathToFileURL(join(directory, "transcript.jsonl")).href }],
})): string {
  const path = join(directory, "antigravity-acp", "conversations", `${ROOT}.db`);
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB)");
    database.prepare("INSERT INTO steps (idx, step_type, step_format, step_payload) VALUES (?, ?, ?, ?)").run(1, 127, 0, step);
  } finally {
    database.close();
  }
  return path;
}

afterEach(async () => {
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("Antigravity child work reader", () => {
  it("reads legacy SQLite invoke records and the child JSONL transcript", async () => {
    const { directory, logUri } = profile();
    legacyDatabase(directory, invokeStep({ callId: "call-1", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }));
    const result = await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: ROOT, launchToolCallId: "call-1" });
    expect(result.children).toEqual([{
      agentId: CHILD,
      launchToolCallId: "call-1",
      role: LAUNCH.role,
      prompt: LAUNCH.prompt,
      entries: [
        { kind: "tool", itemId: "1:0", name: "view_file", input: '{"AbsolutePath":"/project/README.md"}', ok: true },
        { kind: "text", text: "2: child read marker 4242" },
        { kind: "text", text: "marker 4242 found" },
      ],
      truncated: false,
      source: "sqlite",
    }]);
    expect((await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: ROOT, launchToolCallId: "other" })).children).toEqual([]);
  });

  it("reads detached child records and swarm rosters", async () => {
    const { directory, logUri } = profile();
    const brain = join(directory, "antigravity-acp", "brain");
    const subagents = join(brain, ROOT, ".system_generated", "subagents");
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, `${CHILD}.json`), JSON.stringify({
      conversationId: CHILD,
      state: "SUBAGENT_STATE_RUNNING",
      subagentDescriptor: { role: "Swarm Worker (author)" },
    }));
    const messages = join(brain, CHILD, ".system_generated", "messages");
    mkdirSync(messages, { recursive: true });
    writeFileSync(join(messages, "1.json"), JSON.stringify({
      sender: ROOT,
      content: "Write the report",
      sourceMetadata: { tool: { toolCall: { id: "call-swarm", name: "swarm", argumentsJson: JSON.stringify({ tasks: ["Write the report"] }) } } },
    }));
    const swarm = join(brain, ROOT, ".system_generated", "swarm");
    mkdirSync(swarm, { recursive: true });
    writeFileSync(join(swarm, "members.json"), JSON.stringify({
      members: {
        author: { conversation_id: CHILD, role: "worker", wake_mode: "working", desired_state: "RUNNING", phase: "RUNNING" },
        killed: { conversation_id: "bbbbbbbb-2222-4333-8444-555555555555", role: "worker", killed: true },
        coordinator: { conversation_id: ROOT, role: "coordinator" },
      },
    }));
    const result = await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: ROOT });
    expect(result.children[0]).toMatchObject({
      agentId: CHILD,
      launchToolCallId: "call-swarm",
      role: "Swarm Worker (author)",
      prompt: "Write the report",
      source: "detached",
    });
    expect(result.swarm).toEqual([
      { agentId: CHILD, name: "author", role: "worker", killed: false, parked: false, stopped: false, working: true },
      { agentId: "bbbbbbbb-2222-4333-8444-555555555555", name: "killed", role: "worker", killed: true, parked: false, stopped: false, working: false },
    ]);
    expect(logUri).toContain("transcript.jsonl");
  });

  it("bounds transcript tails and rejects linked or malformed files", async () => {
    const { directory } = profile();
    const outside = join(directory, "outside.txt");
    writeFileSync(outside, "SECRET");
    const transcript = join(directory, "antigravity-acp", "brain", CHILD, ".system_generated", "logs", "transcript.jsonl");
    legacyDatabase(directory, invokeStep({
      callId: "call-1",
      launches: [LAUNCH],
      children: [{ id: CHILD, logUri: pathToFileURL(transcript).href }],
    }));
    writeFileSync(transcript, `${transcriptLines().map((line) => JSON.stringify(line)).join("\n")}\n`);
    const result = await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: ROOT, maxTranscriptBytes: 100 });
    expect(result.children[0]?.truncated).toBe(true);
    expect(result.children[0]?.entries.every((entry) => entry.kind !== "text" || !entry.text.includes("SECRET"))).toBe(true);
    if (process.platform !== "win32") {
      rmSync(transcript);
      symlinkSync(outside, transcript);
      expect((await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: ROOT })).children[0]?.entries).toEqual([]);
      rmSync(transcript);
    }
    writeFileSync(transcript, "not-json\n");
    expect((await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: ROOT })).children[0]?.entries).toEqual([]);
    expect(await readAntigravityChildWork({ profileDirectory: directory, rootSessionId: "../escape" })).toEqual({ children: [], swarm: [] });
  });
});
