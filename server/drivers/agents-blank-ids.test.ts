import { describe, expect, it } from "vitest";

import { agentsCallIdentities, agentsCallMember } from "../../shared/agents-tool-names.ts";
import { allowsTool } from "../../shared/tool-scope.ts";
import { WIDGET_SAMPLES } from "../../shared/widget-samples.ts";

import { callTool, type ToolCallContext } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

async function run(name: string, args: Json) {
  const sent: Array<{ path: string; body?: Json }> = [];
  const client: ToolCallContext["client"] = {
    api: async (path, init) => {
      sent.push({ path, ...(init?.body === undefined ? {} : { body: JSON.parse(init.body) as Json }) });
      return { ok: true, messageId: "m1" };
    },
    apiResponse: async (path, init) => ({ ok: true, status: 200, body: await client.api(path, init) }),
  };
  const result = await callTool(name, args, {
    botId: "bot-blank", threadId: "thread-blank", externalRuntime: false, sharedComputers: true, client,
  });
  return { result, sent };
}

/** Each tool that does two things, an id that decides which, and a call that carries no id at all. */
const ROUTES = [
  { name: "session_search", update: "session_read", key: "thread_id", args: { query: "site audit" } },
  { name: "session_search", update: "session_read", key: "message_id", args: { query: "site audit" } },
  { name: "show_html", update: "update_html", key: "app_id", args: { html: "<h1>test</h1>", title: "Test" } },
  { name: "show_widget", update: "update_widget", key: "widget_id", args: { widget: WIDGET_SAMPLES.buildStatus } },
];

describe("a blank id asks for the plain operation", () => {
  it.each(ROUTES)("$name with a blank $key runs as $name, not $update", async ({ name, update, key, args }) => {
    for (const blank of ["", " \t "]) {
      const input = { ...args, [key]: blank };
      expect(agentsCallMember(name, input)).toBe(name);
      expect(agentsCallIdentities(name, input)).toEqual([[name]]);
      // A tool selection judges the call by the name it runs as.
      const tool = { kind: "mcp" as const, server: "agents", name };
      expect(allowsTool({ allow: [`mcp:agents:${name}`] }, tool, input)).toBe(true);
      expect(allowsTool({ allow: [`mcp:agents:${update}`] }, tool, input)).toBe(false);

      const { result, sent } = await run(name, input);
      expect(result.isError).toBeFalsy();
      expect(sent).toHaveLength(1);
      if (name === "session_search") expect(sent[0]!.path).toMatch(/^\/api\/internal\/session-search\?/);
      else {
        expect(sent[0]!.body).toMatchObject({ tool: name });
        expect(sent[0]!.body).not.toHaveProperty(key);
      }
    }
  });

  it.each(ROUTES)("$update without $key refuses before any request", async ({ update, key, args }) => {
    for (const input of [args, { ...args, [key]: "" }, { ...args, [key]: "  " }]) {
      const { result, sent } = await run(update, input);
      expect(result.isError).toBe(true);
      expect(sent).toEqual([]);
    }
  });
});

describe("a read needs both ids as text", () => {
  it.each([[false], [0], [["thread-1"]], [{ id: "thread-1" }]])("refuses a thread_id of %j rather than reading a message from it", async (thread_id) => {
    const { result, sent } = await run("session_read", { thread_id, message_id: "m1" });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("needs both thread_id and message_id") });
    expect(sent).toEqual([]);
  });

  it("refuses a read whose message_id is blank", async () => {
    const { result, sent } = await run("session_search", { query: "audit", thread_id: "thread-old", message_id: "" });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("needs both thread_id and message_id") });
    expect(sent).toEqual([]);
  });
});
