// The tool selection each session's agent is created and resumed with.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { JsonlLocalAgentStore, type LocalAgentStore, type SDKAgent } from "@cursor/sdk";

import { ensureDirs } from "../../config.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { AgentHost, type GrokBuildSdk } from "./agent-host.ts";

let scratch: string;
beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "omb-grok-agent-host-"));
});
afterEach(() => removeTempDir(scratch));

it("gives a resumed session the selection it is loaded with, not the one it was created with", async () => {
  const created: unknown[] = [];
  const resumed: unknown[] = [];
  let closed = 0;
  const agent = (agentId: string): SDKAgent => ({
    agentId,
    model: { id: "composer-2.5" },
    close() { closed += 1; },
    async reload() {},
    async send() { throw new Error("unused in unit test"); },
  } as unknown as SDKAgent);
  const sdk: GrokBuildSdk = {
    JsonlLocalAgentStore,
    Agent: {
      async create(options) {
        const agentId = "agent-selection";
        const store = options.local!.store as unknown as LocalAgentStore;
        const now = Date.now();
        await store.agents.create({ agent: { agentId, cwd: scratch, status: "idle", createdAt: now, updatedAt: now } });
        created.push(options);
        return agent(agentId);
      },
      async resume(agentId, options) {
        resumed.push(options);
        return agent(agentId);
      },
    },
  };
  const host = new AgentHost({
    sdk,
    policy: { sandbox: false, autoReview: false, settingSources: [] },
    storeDir: join(scratch, "agents"),
    defaultModel: "composer-2.5",
    notify: () => {},
  });
  host.authenticate("key_test_1234");

  const sessionId = await host.newSession(scratch, [], { disallowedTools: ["generateImage"] });
  expect(created.at(-1)).toMatchObject({ disallowedTools: ["generateImage"] });

  // The same selection keeps the live agent; another one resumes the session as a new agent with its own options.
  await host.loadSession(sessionId, scratch, [], { disallowedTools: ["generateImage"] });
  expect(resumed).toEqual([]);
  expect(closed).toBe(0);
  await host.loadSession(sessionId, scratch, [], { tools: ["read", "mcp"] });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({ tools: ["read", "mcp"] });
  expect(closed).toBe(1);
});
