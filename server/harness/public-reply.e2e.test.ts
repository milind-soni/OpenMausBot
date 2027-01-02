import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../../scripts/control-omb.ts";
import { mask } from "../redact.ts";
import { openSse } from "../testing/sse.ts";

it("streams masked tool previews and the same masked words over SSE as the completed reply", async () => {
  const secret = "sk-" + "x".repeat(24);
  const fixture = await launchVerificationServer({
    FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Bash", input: { command: `echo ${secret}` }, output: `Printed ${secret}` }]),
    FAKE_CLAUDE_REPLIES: JSON.stringify([`Reply ${secret}`]),
  });
  const { url } = fixture.info;
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Reply fixture", "--url", url]) as { bot: { id: string; activeTaskId: string } };
    const stream = await openSse(`${url}/api/events`, { origin: url });
    try {
      await runControlOmb(["send", "--bot", bot.id, "--text", "Give a short answer.", "--url", url]);
      await stream.until(frame => frame.event?.threadId === bot.activeTaskId && frame.event.type === "turn.completed", 30_000);
      const events = stream.frames.filter(frame => frame.event?.threadId === bot.activeTaskId).map(frame => frame.event);
      expect(events).toContainEqual(expect.objectContaining({ type: "item.started", itemType: "tool", summary: `echo ${mask(secret)}` }));
      expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "tool", output: `Printed ${mask(secret)}` }));
      expect(events).toContainEqual(expect.objectContaining({ type: "content.delta", delta: `Reply ${mask(secret)}` }));
      expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: `Reply ${mask(secret)}` }));
      expect(JSON.stringify(stream.frames)).not.toContain(secret);
    } finally { stream.close(); }
  } finally { await fixture.close(); }
}, 120_000);
