import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";
import { composeMessage } from "../../src/lib/composer-attachments.js";
import { pointDelivery, sendPoint } from "../../src/lib/point-chat.js";
import type { ScreenPick } from "../../shared/screen-pick.ts";
const transport = vi.hoisted(() => ({ url: "", loseReceipt: true, sends: [] as string[] }));
vi.mock("@/state/api", () => ({ api: async (path: string, init: RequestInit = {}) => {
  const response = await fetch(`${transport.url}${path}`, { ...init, headers: init.headers ?? { "content-type": "application/json" } });
  const body = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(body));
  if (path.endsWith("/messages") && init.method === "POST") {
    transport.sends.push(String(init.body));
    if (transport.loseReceipt) { transport.loseReceipt = false; throw new Error("response lost after acceptance"); }
  }
  return body;
} }));

it("retries an accepted popup message once with the same identity and image receipt, and reads back the quiet conversation", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  transport.url = fixture.info.url; transport.loseReceipt = true; transport.sends = [];
  const evidence: unknown[] = [];
  try {
    const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: fixture.info.url } }) as Promise<any>;
    const api = async (path: string, body?: unknown) => {
      const res = await fetch(`${fixture.info.url}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const answer = await res.json() as any;
      evidence.push({ path, status: res.status, answer });
      expect(res.ok, JSON.stringify(answer)).toBe(true);
      return answer;
    };
    const bot = (await cli("new-bot", "--name", "Point review")).bot;
    const plan = join(fixture.info.dataDir, "room-plan.json");
    writeFileSync(plan, JSON.stringify({ [bot.id]: { steps: [], reply: "I can see the synthetic screen pick." } }));
    const made = await api(`/api/bots/${bot.id}/tasks`, { select: false, quiet: true, sendId: "review-create-thread-1", title: "Show and tell" });
    const threadId = made.task.threadId;
    expect(made.task.quiet).toBe(true);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    const uploaded = await fetch(`${fixture.info.url}/api/attachments`, { method: "POST", headers: { "content-type": "image/png" }, body: png });
    expect(uploaded.ok).toBe(true);
    const image = await uploaded.json() as any;
    const pick: ScreenPick = { kind: "screen", what: "spot", app: { name: "Synthetic Notes" }, display: { width: 1440, height: 900 }, point: { x: 100, y: 100 }, picture: "review.png", element: { role: "AXTextField", value: "SYNTHETIC_PRIVATE_TYPED_VALUE", rect: { x: 90, y: 90, width: 40, height: 20 } } };
    const text = composeMessage("Describe this synthetic selection once", [{ kind: "image", id: "review-image", path: image.path, name: "review.png", size: image.bytes, mime: image.mime }]);
    const body = { threadId, text, pointed: [pick], sendId: "review-first-send-0001" };
    const wait = async () => {
      const state = await cli("wait", "--thread", threadId, "--timeout", "30");
      evidence.push({ wait: state }); expect(state.status).toBe("settled"); expect(state.state).not.toBe("failed");
    };
    const delivery = pointDelivery();
    const capture = { id: 1, pick, app: "Synthetic Notes", picture: { bytes: new Uint8Array(png), url: "", width: 1, height: 1 } };
    delivery.uploads.set(1, { id: "fixture-image-receipt", image: { kind: "image", id: "fixture-image", path: image.path, name: "review.png", mime: image.mime, size: image.bytes } });
    await expect(sendPoint({ botId: bot.id, threadId }, "Describe this synthetic selection once", [capture], delivery)).rejects.toThrow("response lost");
    await wait();
    await sendPoint({ botId: bot.id, threadId }, "Describe this synthetic selection once", [capture], delivery);
    expect(transport.sends).toHaveLength(2);
    expect(transport.sends[0]).toBe(transport.sends[1]);
    expect((await api(`/api/threads/${threadId}/messages?limit=50`)).messages.filter((row: any) => row.role === "user")).toHaveLength(1);
    await api(`/api/bots/${bot.id}/messages`, { ...body, sendId: "deliberately-new-request" });
    await wait();
    const transcript = (await api(`/api/threads/${threadId}/messages?limit=50`)).messages;
    expect(transcript.filter((m: any) => m.role === "user")).toHaveLength(2);
    expect(transcript.some((m: any) => m.role === "bot" && m.text?.includes("synthetic screen pick"))).toBe(true);
    const turns = readFileSync(`${plan}.evidence.jsonl`, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.botId === bot.id && row.prompt !== undefined);
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns[0].prompt)).toContain("pointed at their own screen");
    expect(JSON.stringify(turns[0].prompt)).not.toContain("SYNTHETIC_PRIVATE_TYPED_VALUE");
    const abort = new AbortController();
    try {
      const feed = await fetch(`${fixture.info.url}/api/events?screens=off`, { signal: abort.signal });
      const reader = feed.body!.getReader(); const firstFrame = new TextDecoder().decode((await reader.read()).value);
      evidence.push({ lateStream: firstFrame });
      expect(firstFrame).toContain('"resumed":false');
      expect(firstFrame).not.toContain("I can see the synthetic screen pick");
      await reader.cancel();
    } finally { abort.abort(); }
  } finally {
    const path = `${fixture.info.logPath}.point-verification.json`;
    writeFileSync(path, JSON.stringify(evidence, null, 2));
    console.log(`Point verification evidence: ${path}`);
    await fixture.close();
  }
}, 90_000);
