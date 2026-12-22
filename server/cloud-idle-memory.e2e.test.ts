import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("keeps concurrent chats, searches and paged document comparisons usable", async () => {
  const key = randomUUID();
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: key });
  const evidence: unknown[] = [{ fixture: fixture.info }];
  const control = async (...args: string[]) => {
    const command = [...args, "--url", fixture.info.url];
    const result = await runControlOmb(command);
    evidence.push({ command, result });
    return result as any;
  };
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const started = performance.now();
    const response = await fetch(fixture.info.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: fixture.info.url, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
    });
    const result = await response.json() as any;
    evidence.push({ path, status: response.status, elapsedMs: performance.now() - started, result: path === "/api/testing/internal-capability" ? { issued: true } : result });
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  try {
    expect(await control("doctor")).toMatchObject({ ok: true });
    const bots: Array<{ id: string; activeTaskId: string }> = [];
    for (const name of ["Research", "Writer", "Reviewer"]) bots.push((await control("new-bot", "--name", name)).bot);
    const documents = (await control("new-bot", "--name", "Documents")).bot;
    const { token } = await api("/api/testing/internal-capability", {
      botId: documents.id, threadId: documents.activeTaskId, kind: "agents",
    }, { "x-openmausbot-test-capability": key });
    const original = Array.from({ length: 120 }, (_, i) => `Item ${i} costs ten dollars.`).join("\n\n");
    const edited = Array.from({ length: 120 }, (_, i) => `Item ${i} costs twenty dollars.`).join("\n\n");
    const compare = (start = 1) => api("/api/internal/what-changed", {
      original_text: original, edited_text: edited, start,
    }, { authorization: `Bearer ${token}` });
    for (let round = 0; round < 3; round++) {
      await Promise.all(bots.map((bot, i) => control("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", `cloud-memory-task-${round}-${i}`)));
      const [searches, page] = await Promise.all([
        Promise.all(bots.map((bot) => api(`/api/search?q=cloud-memory-task&threadId=${encodeURIComponent(bot.activeTaskId)}`))),
        compare(),
      ]);
      expect(searches.every((result) => result.hits.length > 0)).toBe(true);
      for (let i = 0; i < bots.length; i++) expect(searches[i].hits.every((hit: { threadId: string }) => hit.threadId === bots[i].activeTaskId)).toBe(true);
      expect(JSON.parse(page.text.split("\n")[0]).changed).toBe(120);
      expect(await compare()).toEqual(page);
      const next = await compare(51);
      expect(next.text).toContain("51. changed");
      expect(next.text).not.toContain("\n1. changed");
      expect((await api("/api/health"))).toBeTruthy();
      for (const bot of bots) {
        expect(await control("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).toMatchObject({ status: "settled" });
        const messages = await control("messages", "--bot", bot.id, "--task", bot.activeTaskId, "--limit", "20");
        expect(JSON.stringify(messages)).toContain("hello from fake claude");
      }
    }
  } finally {
    const evidencePath = `${fixture.info.logPath}.idle-memory.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ evidencePath }));
    await fixture.close();
  }
}, hostTimeout(90_000));
