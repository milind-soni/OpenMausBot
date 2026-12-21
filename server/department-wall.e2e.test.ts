import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { handleToolCall, request } from "../scripts/mcp-server.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

it("hands work across departments only through their Chiefs, refuses the rest by naming the Chief, and leaves rooms alone", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const env = { OPENMAUSBOT_URL: session.info.url };
  const cli = (...args: string[]) => runControlOmb(args, { env }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  const tool = (name: string, args: Record<string, unknown>) => handleToolCall(name, args, (path, options) => request(path, options, session.info.url)) as Promise<any>;
  try {
    const bot = async (name: string, section: string, chief = false) => {
      const made = (await cli("new-bot", "--name", name, "--section", section)).bot;
      if (chief) await api(`/api/bots/${made.id}`, { chiefOfStaff: true, acknowledgePeerScope: true }, "PATCH");
      return made;
    };
    const atlas = await bot("Atlas", "Engineering", true), scout = await bot("Scout", "Engineering");
    const sage = await bot("Sage", "Research", true), finder = await bot("Finder", "Research");
    const planPath = join(session.info.dataDir, "room-plan.json");
    const plan: Record<string, any> = { [atlas.id]: { reply: "Atlas here" }, [sage.id]: { reply: "Sage here" }, [finder.id]: { reply: "Found it" }, [scout.id]: { reply: "Done" } };
    const turns = (): any[] => { try { return readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line)); } catch { return []; } };
    const handTo = async (from: any, to: any, ok: boolean, extra: Record<string, unknown> = {}) => {
      plan[from.id] = { steps: [{ ...(ok ? {} : { expectError: true }), arguments: { bot_ids: [to.id], message: "Find the public pricing pages", ...extra } }], reply: "Sent" };
      writeFileSync(planPath, JSON.stringify(plan));
      const before = turns().length;
      await cli("send", "--bot", from.id, "--text", "Get this researched");
      expect((await cli("wait", "--bot", from.id, "--timeout", "30")).status).toBe("settled");
      const turn = turns().slice(before).find((one: any) => one.botId === from.id && one.evidence?.some((entry: any) => entry.step));
      if (!turn) throw new Error(JSON.stringify(turns().slice(before).map((one: any) => [one.botId, one.turnIndex, one.resumed, one.unplanned])));
      return { text: turn.evidence.find((entry: any) => entry.step).response.result.content[0].text as string, system: String(turn.system ?? "") };
    };
    const reached = (to: any) => readHandoffs(session.info.dataDir).some((node: any) => node.parentId && node.botId === to.id);
    writeFileSync(planPath, JSON.stringify(plan));

    const isolated = await handTo(scout, finder, false);
    expect(isolated.text).toContain("this team's departments don't hand work to each other");
    expect(reached(finder)).toBe(false);

    const saved = await api("/api/sidebar-sections/coordination", { enabled: false, mode: "all", reach: "chiefs" }, "PUT");
    expect(saved.coordination.reach).toBe("chiefs");

    const specialist = await handTo(scout, finder, false);
    expect(specialist.text).toBe("Finder is in Research, and departments on this team reach each other through their Chiefs, so nothing was sent. Hand it to Atlas instead, who is in charge of Engineering, and say what you need from Research.");
    expect(specialist.system).toContain("hand work for another department to Atlas, who is in charge of Engineering");
    expect(reached(finder)).toBe(false);

    expect((await handTo(atlas, finder, false)).text).toContain("Hand it to Sage instead, who is in charge of Research");
    await handTo(atlas, sage, true);
    expect(reached(sage)).toBe(true);

    const room = (await tool("create_channel", { name: "Pricing", member_ids: [scout.id, finder.id] })).channel;
    await handTo(scout, finder, true, { group_id: room.id });
    expect(reached(finder)).toBe(true);

    const theirs = (await tool("create_channel", { name: "Research desk", member_ids: [sage.id, finder.id] })).channel;
    expect((await handTo(scout, finder, false, { group_id: theirs.id })).text).toContain("Hand it to Atlas instead");

    const older = await api("/api/sidebar-sections/coordination", { enabled: false, mode: "all" }, "PUT");
    expect(older.coordination.reach).toBe("chiefs");

    await api("/api/sidebar-sections/coordination", { enabled: false, mode: "all", reach: "closed" }, "PUT");
    expect((await handTo(atlas, sage, false)).text).toContain("this team's departments don't hand work to each other");

    await api("/api/sidebar-sections/coordination", { enabled: false, mode: "all", reach: "open" }, "PUT");
    const open = await handTo(scout, finder, true);
    expect(open.system).not.toContain("through their Chiefs");
  } finally {
    await session.close();
  }
}, 120_000);
