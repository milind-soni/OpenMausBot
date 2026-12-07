import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("keeps a late tool result from changing an interrupted turn's activity", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "interrupted-tool" });
  const { url } = fixture.info;
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Tool fixture", "--url", url]) as {
      bot: { id: string; activeTaskId: string };
    };
    const threadId = bot.activeTaskId;
    const cli = (...args: string[]) => runControlOmb([...args, "--bot", bot.id, "--task", threadId, "--url", url]);
    const toolRows = async () => {
      const response = await fetch(`${url}/api/threads/${threadId}/messages?limit=20`, { signal: AbortSignal.timeout(5_000) });
      expect(response.ok).toBe(true);
      const { messages } = await response.json() as { messages: Array<{ id: string; tool?: { name: string; output?: string } }> };
      return messages.filter((line) => line.tool?.name === "Read");
    };

    await cli("send", "--text", "Run the first tool");
    expect(await cli("wait", "--timeout", "30")).toMatchObject({ status: "failed" });
    const before = await toolRows();
    expect(before).toHaveLength(1);
    expect(before[0]?.tool?.output).toBeUndefined();

    await cli("send", "--text", "Follow up on the interrupted tool");
    expect(await cli("wait", "--timeout", "30")).toMatchObject({ status: "settled" });
    const after = await toolRows();
    expect(after).toHaveLength(2);
    expect(after.find((line) => line.id === before[0]?.id)).toEqual(before[0]);
    expect(after.find((line) => line.id !== before[0]?.id)?.tool)
      .toMatchObject({ ok: true, output: "second result" });
  } finally {
    await fixture.close();
  }
}, hostTimeout(90_000));
