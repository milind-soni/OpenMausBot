import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it.each([
  { provider: "customAcp", instanceId: "myAgent", model: "agent-default", file: "custom-acp-launch" },
  { provider: "hermes", instanceId: "hermes", model: "hermes-default", file: "hermes-launch" },
] as const)("switches $provider between harnesses without carrying instructions, tools or session state across modes", async ({ provider, instanceId, model, file }) => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, [provider]);
  const { url, dataDir } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const dump = (suffix: string) => readFileSync(join(dataDir, file + ".json." + suffix), "utf8");
  try {
    const { bot } = await control("new-bot", "--name", "Scout");
    const threadId = bot.activeTaskId ?? bot.threadId;
    const patch = async (body: Record<string, unknown>, status = 200) => {
      const res = await fetch(url + "/api/bots/" + bot.id, { method: "PATCH",
        headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body) });
      const result = await res.json() as { bot?: { acpHarness?: string }; error?: string };
      expect(res.status, JSON.stringify(result)).toBe(status);
      return result.bot;
    };
    const dataContext = { cardId: "c_12", draftSql: "select 42" };
    const turn = async (text: string, context?: typeof dataContext) => {
      const sent = await fetch(url + "/api/bots/" + bot.id + "/messages", {
        method: "POST", headers: { origin: url, "content-type": "application/json" },
        body: JSON.stringify({ threadId, text, dataContext: context }),
      });
      expect(sent.status, await sent.text()).toBe(202);
      expect((await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "25")).status).toBe("settled");
      return JSON.parse(dump("prompts.jsonl").trim().split("\n").at(-1)!);
    };
    await patch({ acpHarness: "wrong" }, 400);
    await patch({ acpHarness: "agent" }, 400);
    await patch({ modelSelection: { instanceId, model }, soul: "Use the golden notebook." });
    const managed = await turn("first managed turn");
    expect(dump("prompt.json")).toContain("golden notebook");
    expect(JSON.parse(dump("mcp.json")).length).toBeGreaterThan(0);
    expect(await patch({ acpHarness: "agent" })).toMatchObject({ acpHarness: "agent" });
    await patch({ modelSelection: bot.modelSelection }, 400);
    const native = await turn("just these words", dataContext);
    expect(native.pid).not.toBe(managed.pid);
    expect(JSON.parse(dump("prompt.json"))).toEqual([{ type: "text", text: "just these words" }]);
    expect(JSON.parse(dump("mcp.json"))).toEqual([]);
    await patch({ acpHarness: "agent" });
    expect(await turn("next message")).toMatchObject({ sessionId: native.sessionId, pid: native.pid });
    expect(JSON.parse(dump("prompt.json"))).toEqual([{ type: "text", text: "next message" }]);
    const preview = await fetch(url + "/api/bots/" + bot.id + "/system-prompt");
    expect(await preview.json()).toMatchObject({ sections: [], totalBytes: 0 });
    const upload = await fetch(url + "/api/files?name=proof.txt", {
      method: "POST", headers: { origin: url, "content-type": "application/octet-stream" }, body: "Attachment proof",
    });
    expect(upload.status).toBe(201);
    const uploaded = await upload.json() as { path: string };
    const attachment = `Read this file.\n<attached-file path="${uploaded.path}" name="proof.txt" />`;
    await turn(attachment);
    expect(JSON.parse(dump("prompt.json"))).toEqual([{ type: "text", text: attachment }]);
    await patch({ acpHarness: "mausbot" });
    expect((await turn("last managed turn", { cardId: "c_13", draftSql: "select 43" })).pid).not.toBe(native.pid);
    expect(dump("prompt.json")).toContain("select 43");
    expect(dump("prompt.json")).not.toContain(dataContext.draftSql);
    expect(dump("prompt.json")).toContain("golden notebook");
    expect(dump("prompt.json")).not.toContain("just these words");
    const history = await (await fetch(url + "/api/threads/" + threadId + "/messages", { headers: { origin: url } })).json() as { messages: { role: string; text: string; dataContext?: typeof dataContext }[] };
    expect(history.messages.find(row => row.text === "just these words")?.dataContext).toEqual(dataContext);
    expect(history.messages.filter(row => row.role === "user").map(row => row.text))
      .toEqual(["first managed turn", "just these words", "next message", attachment, "last managed turn"]);
  } finally {
    await fixture.close();
  }
}, 90_000);
