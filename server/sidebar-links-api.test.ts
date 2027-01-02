// The only provider is the launcher's fake CLI; the teammate waits on a gate.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

it("gives the sidebar a masked one-line summary of an open handoff while it runs, and none after", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const api = async (path: string) => (await fetch(`${fixture.info.url}${path}`)).json() as Promise<any>;
  const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  try {
    const sender = (await control(["new-bot", "--name", "Link sender"])).bot;
    const teammate = (await control(["new-bot", "--name", "Link teammate"])).bot;
    const gate = join(fixture.info.dataDir, "link-teammate.gate");
    writeFileSync(join(fixture.info.dataDir, "room-plan.json"), JSON.stringify({
      [sender.id]: {
        steps: [{ arguments: { bot_ids: [teammate.id], request_key: "link-check", message: "Review the September invoice and report back" } }],
        reply: "Sent.", resumeReply: "The teammate finished.",
      },
      [teammate.id]: { gateFile: gate, reply: "PRIVATE_RESULT_TEXT" },
    }));
    await control(["send", "--bot", sender.id, "--task", sender.activeTaskId, "--text", "Ask the teammate to review the invoice."]);
    const nodes = () => readHandoffs(fixture.info.dataDir);
    await expect.poll(() => { try { return nodes().find(node => node.botId === teammate.id)?.status; } catch { return undefined; } }, { timeout: 15_000 }).toBe("running");
    const workThread = nodes().find(node => node.botId === teammate.id)!.threadId;

    const live = await api("/api/sidebar-links");
    expect(live.links).toEqual([{ sourceBotId: sender.id, targetBotId: teammate.id, threadId: workThread, summary: "Review the September invoice and report back" }]);
    expect(JSON.stringify(live)).not.toContain("PRIVATE_RESULT_TEXT");

    writeFileSync(gate, "finish the teammate");
    expect((await control(["wait", "--bot", sender.id, "--task", sender.activeTaskId, "--timeout", "15"])).status).toBe("settled");
    await expect.poll(async () => (await api("/api/sidebar-links")).links, { timeout: 15_000 }).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 45_000);
