import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { ENGINE_IMAGE_DROPPED } from "./engine-images.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import type { UsageRow } from "./usage-ledger.ts";

it.each(["person", "routine", "goal", "calendar"] as const)("keeps the engine image policy for a %s room turn", async (origin) => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined,
    { scripted: true }, ["codex"], undefined, undefined, (config, dataDir) => {
      config.imageGen = { maxPerTurn: 1 };
      config.instances.codex.config.fullAuto = true;
      config.instances.codex.environment = {
        FAKE_CODEX_MODE: "image", FAKE_CODEX_IMAGE_COUNT: "2",
        FAKE_CODEX_DUMP: join(dataDir, "codex-images.json"), FAKE_CODEX_DUMP_TURNS_ONLY: "1",
      };
    });
  const cli = (...args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${session.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: session.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
    });
    const value = await response.json() as any;
    expect(response.ok, JSON.stringify(value)).toBe(true);
    return value;
  };
  try {
    expect((await cli("doctor")).ok).toBe(true);
    const director = (await cli("new-bot", "--name", "Director", "--section", "Art")).bot;
    const artist = (await cli("new-bot", "--name", "Artist", "--section", "Art")).bot;
    const pictureBot = origin === "goal" ? director : artist;
    await cli("set-model", "--bot", pictureBot.id, "--instance", "codex", "--model", "gpt-fake-default");
    const call = origin === "calendar" ? (await api("POST", "/api/calendar-calls", {
      name: "Artwork call", description: "Have Artist draw a mouse.", botIds: [director.id, artist.id],
      schedule: { type: "once", at: Date.now() + 3_600_000 },
    })).call : undefined;
    const room = call ? (await api("POST", `/api/calendar-calls/${call.id}/room`)).group : (await api("POST", "/api/groups", {
      name: "Artwork", memberIds: [director.id, artist.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: director.id } },
    })).group;
    writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({
      [director.id]: {
        steps: [{ arguments: { group_id: room.id, bot_ids: [artist.id], message: "Draw a mouse for this assignment." } }],
        reply: "Assigned the artwork.", resumeReply: "Artwork checked.",
      },
    }));
    let calendarSendId: string | undefined;
    if (origin === "person") {
      await api("POST", `/api/groups/${room.id}/messages`, { text: "@Director Have Artist draw a mouse." });
      expect((await cli("wait", "--channel", room.id, "--timeout", "30")).status).toBe("settled");
    } else if (origin === "routine") {
      const routine = (await api("POST", "/api/routines", {
        name: "Artwork routine", prompt: "Have Artist draw a mouse in the Artwork room.", botId: director.id,
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
      })).routine;
      const run = (await api("POST", `/api/routines/${routine.id}/run`)).run;
      await expect.poll(async () => (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id)?.status,
        { timeout: 30_000 }).toBe("completed");
    } else if (origin === "calendar") {
      const scheduledFor = Date.now();
      calendarSendId = `calendar_${call.id}_${scheduledFor}`;
      await api("PATCH", `/api/calendar-calls/${call.id}`, { schedule: { type: "once", at: scheduledFor } });
      await expect.poll(async () => {
        const lines = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages as any[];
        return lines.some((line) => line.sendId === calendarSendId);
      }, { timeout: 30_000 }).toBe(true);
      expect((await cli("wait", "--channel", room.id, "--timeout", "30")).status).toBe("settled");
    } else {
      await api("POST", `/api/groups/${room.id}/messages`, { text: "Draw a mouse.", mode: "goal" });
      await expect.poll(async () => {
        const lines = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages as any[];
        return lines.find((line) => line.kind === "goal.run")?.goalRun?.status;
      }, { timeout: 30_000 }).toBe("blocked");
    }
    const db = new DatabaseSync(join(session.info.dataDir, "runtime.db"), { readOnly: true });
    const assignments = (() => {
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map((row) => JSON.parse(row.json)); }
      finally { db.close(); }
    })();
    const work = assignments.find((row) => (origin === "goal" ? !row.parentId : row.parentId) && row.assignee.botId === pictureBot.id);
    expect(work).toMatchObject({ assignee: { destination: { kind: "room_thread", threadId: room.threadId } } });
    if (origin === "goal") expect(work.goalRunId).toEqual(expect.any(String));
    else expect(work.status).toBe("completed");
    const root = assignments.find((row) => row.id === work.rootId);
    expect.soft(root.origin.kind).toBe(origin === "routine" ? "routine" : origin === "calendar" ? "outside" : "person");

    const launch = JSON.parse(readFileSync(join(session.info.dataDir, "codex-images.json"), "utf8")) as { argv: string[] };
    const messages = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages as any[];
    if (calendarSendId) expect(messages.filter((message) => message.sendId === calendarSendId)).toHaveLength(1);
    const pictures = messages.filter((message) => message.from?.botId === pictureBot.id).flatMap((message) => message.attachments ?? [])
      .filter((attachment) => attachment.kind === "image");
    expect.soft(launch.argv.includes("features.image_generation=false")).toBe(origin !== "person");
    expect.soft(pictures).toHaveLength(origin === "person" ? 1 : 0);
    if (origin !== "goal") expect.soft(messages.some((message) => message.tool?.name === (origin === "person"
      ? ENGINE_IMAGE_DROPPED.perReply(1) : ENGINE_IMAGE_DROPPED.notPerson))).toBe(true);
  } finally {
    await session.close();
  }
}, hostTimeout(90_000));

it("keeps a queued calendar call from taking the active person's usage attribution", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${session.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: session.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
    });
    const value = await response.json() as any;
    expect(response.ok, JSON.stringify(value)).toBe(true);
    return value;
  };
  try {
    expect((await cli("doctor")).ok).toBe(true);
    const director = (await cli("new-bot", "--name", "Director", "--section", "Calendar")).bot;
    const peer = (await cli("new-bot", "--name", "Peer", "--section", "Calendar")).bot;
    const call = (await api("POST", "/api/calendar-calls", {
      name: "Queued calendar call", description: "Complete the scheduled room turn.", botIds: [director.id, peer.id],
      schedule: { type: "once", at: Date.now() + 3_600_000 },
    })).call;
    const room = (await api("POST", `/api/calendar-calls/${call.id}/room`)).group;
    const personReady = join(session.info.dataDir, "person-ready");
    const personGate = join(session.info.dataDir, "person-finish");
    const calendarReady = join(session.info.dataDir, "calendar-ready");
    const calendarGate = join(session.info.dataDir, "calendar-finish");
    writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({
      [director.id]: { turns: [
        { readyFile: personReady, gateFile: personGate, reply: "Person turn completed." },
        { readyFile: calendarReady, gateFile: calendarGate, reply: "Calendar turn completed." },
        { reply: "Person follow-up completed." },
      ] },
      [peer.id]: { reply: "Calendar peer completed." },
    }));
    const ledger = () => {
      const directory = join(session.info.dataDir, "usage");
      if (!existsSync(directory)) return [];
      return readdirSync(directory).filter((name) => name.endsWith(".jsonl")).sort().flatMap((name) => {
        const text = readFileSync(join(directory, name), "utf8");
        return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as UsageRow);
      }).filter((row) => row.botId === director.id && row.threadId === room.threadId);
    };
    await api("POST", `/api/groups/${room.id}/messages`, { text: "@Director Complete the person's request." });
    await expect.poll(() => existsSync(personReady), { timeout: 30_000 }).toBe(true);
    expect(ledger()).toHaveLength(0);

    const scheduledFor = Date.now();
    const calendarSendId = `calendar_${call.id}_${scheduledFor}`;
    await api("PATCH", `/api/calendar-calls/${call.id}`, { schedule: { type: "once", at: scheduledFor } });
    await expect.poll(async () => {
      const lines = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages as any[];
      return lines.some((line) => line.sendId === calendarSendId);
    }, { timeout: 30_000 }).toBe(true);
    expect(existsSync(calendarReady)).toBe(false);
    expect(ledger()).toHaveLength(0);

    writeFileSync(personGate, "finish");
    await expect.poll(() => existsSync(calendarReady), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => ledger().length, { timeout: 10_000 }).toBe(1);
    writeFileSync(calendarGate, "finish");
    expect((await cli("wait", "--channel", room.id, "--timeout", "30")).status).toBe("settled");
    await expect.poll(() => ledger().length, { timeout: 10_000 }).toBe(2);

    await api("POST", `/api/groups/${room.id}/messages`, { text: "@Director Complete the person's follow-up." });
    expect((await cli("wait", "--channel", room.id, "--timeout", "30")).status).toBe("settled");
    await expect.poll(() => ledger().length, { timeout: 10_000 }).toBe(3);
    expect(ledger().map((row) => row.trigger)).toEqual([
      { kind: "owner" }, { kind: "routine", label: call.name }, { kind: "owner" },
    ]);
  } finally {
    await session.close();
  }
}, hostTimeout(90_000));
