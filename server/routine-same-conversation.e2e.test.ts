import { realpathSync } from "node:fs";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { Routine, RoutineInput, RoutineRun } from "./routines.ts";

it("keeps a routine conversation across real HTTP runs until the setting is turned off", async () => {
  const fixture = await launchVerificationServer();
  const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
  const api = async <T>(method: string, path: string, status: number, body?: unknown): Promise<T> => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json() as T;
    if (method !== "GET") console.info(JSON.stringify({ method, path, request: body, status: response.status, result }));
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  try {
    console.info(JSON.stringify({ url: fixture.info.url, pid: fixture.info.pid, logPath: realpathSync(fixture.info.logPath) }));
    expect(await control("doctor")).toMatchObject({ ok: true });
    const { bot } = await control("new-bot", "--name", "Routine conversation fixture") as { bot: { id: string } };
    const input: RoutineInput = {
      name: "Routine conversation fixture", prompt: "Report the current fixture state.", botId: bot.id,
      enabled: false, sameConversation: true,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    };
    const { routine } = await api<{ routine: Routine }>("POST", "/api/routines", 201, input);
    const path = `/api/routines/${routine.id}`;
    expect(routine.sameConversation).toBe(true);
    const patch = async (body: Partial<RoutineInput>, target = path) => (await api<{ routine: Routine }>("PATCH", target, 200, body)).routine;
    const list = () => api<{ routines: Routine[]; runs: RoutineRun[] }>("GET", "/api/routines", 200);
    const run = async () => {
      const { run } = await api<{ run: RoutineRun }>("POST", `${path}/run`, 201);
      const read = async () => (await list()).runs.find((candidate) => candidate.id === run.id);
      await expect.poll(async () => (await read())?.status, { timeout: 15_000 }).toBe("completed");
      const finished = (await read())!;
      expect(finished.threadId).toBeTruthy();
      console.info(JSON.stringify({ finished }));
      return finished.threadId!;
    };

    expect((await patch({ name: "Renamed routine" })).sameConversation).toBe(true);
    expect((await list()).routines.find(({ id }) => id === routine.id)?.sameConversation).toBe(true);
    const firstThread = await run();
    expect(await run()).toBe(firstThread);
    const target = ["--bot", bot.id, "--task", firstThread];
    const wait = await control("wait", ...target);
    const transcript = await control("messages", ...target, "--limit", "20") as { messages: Array<{ role: string; text?: string }> };
    console.info(JSON.stringify({ wait, transcript }));
    expect(wait).toMatchObject({ status: "settled", taskId: firstThread });
    expect(transcript.messages.filter(({ role, text }) => role === "bot" && text === "hello from fake claude")).toHaveLength(2);

    expect((await patch({ sameConversation: false })).sameConversation).toBeUndefined();
    const thirdThread = await run();
    const fourthThread = await run();
    expect(new Set([firstThread, thirdThread, fourthThread]).size).toBe(3);
    expect((await patch({ sameConversation: true })).sameConversation).toBe(true);
    expect(await run()).toBe(fourthThread);
    await control("threads", "delete", bot.id, fourthThread, "--yes");
    const replacement = await run();
    expect(replacement).not.toBe(fourthThread);
    expect(await run()).toBe(replacement);

    const leftOut = { ...input, sameConversation: undefined };
    expect((await api<{ routine: Routine }>("POST", "/api/routines", 201, leftOut)).routine.sameConversation).toBe(true);
    expect((await api<{ routine: Routine }>("POST", "/api/routines", 201, { ...leftOut, sameConversation: false })).routine.sameConversation).toBeUndefined();
    expect((await api<{ routine: Routine }>("POST", "/api/routines", 201, { ...leftOut, schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine.sameConversation).toBeUndefined();
    expect((await api<{ routine: Routine }>("POST", "/api/routines", 201, { ...leftOut, schedule: { type: "limit_reset", engine: "claude", repeat: "every_reset" } })).routine.sameConversation).toBeUndefined();
    const once = await api<{ routine: Routine }>("POST", "/api/routines", 201, { ...input, schedule: { type: "once", at: Date.now() + 3_600_000 } });
    expect((await patch({ name: "Renamed one-time routine" }, `/api/routines/${once.routine.id}`)).sameConversation).toBe(true);
    const limitReset = { type: "limit_reset", engine: "claude", repeat: "every_reset" } as const;
    const limitResetError = { error: "A limit-reset routine already continues its conversation" };
    expect(await api("POST", "/api/routines", 400, { ...input, schedule: limitReset })).toMatchObject(limitResetError);
    expect(await api("PATCH", path, 400, { schedule: limitReset })).toMatchObject(limitResetError);
    const converted = await patch({ schedule: limitReset, sameConversation: false });
    expect(converted.schedule).toMatchObject(limitReset);
    expect(converted.sameConversation).toBeUndefined();
  } finally {
    await fixture.close();
  }
}, 90_000);
