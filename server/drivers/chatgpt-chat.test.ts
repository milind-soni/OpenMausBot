import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { ChatGptChatDriver, chatgptPlanRefusal, codexCatalog } from "./chatgpt-chat.ts";

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: object) => `${b64({ alg: "none" })}.${b64(claims)}.fixture`;
const later = () => Math.floor(Date.now() / 1000) + 3600;
const accessToken = (name: string, exp = later()) => jwt({ exp, name, "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture" } });

/** A made-up Codex ChatGPT login in a temporary Codex home; never a real one. */
function codexLogin(home: string, access: string) {
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: access, refresh_token: "refresh-fixture", account_id: "acct-fixture", id_token: jwt({ sub: "user-fixture", email: "person@example.test" }) },
  }), { mode: 0o600 });
}

/** A stand-in Codex app-server: `account/read` with refreshToken writes a renewed login, as Codex does. */
function fakeCodex(dir: string, renewed: string): string {
  const path = join(dir, "codex-fixture.mjs");
  writeFileSync(path, `#!${process.execPath}
import { writeFileSync, readFileSync } from "node:fs";
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n");
    if (message.id === 2) {
      if (message.params.refreshToken) {
        const file = process.env.CODEX_HOME + "/auth.json";
        const auth = JSON.parse(readFileSync(file, "utf8"));
        auth.tokens.access_token = ${JSON.stringify(renewed)};
        writeFileSync(file, JSON.stringify(auth));
      }
      process.stdout.write(JSON.stringify({ id: 2, result: { account: { type: "chatgpt", email: "person@example.test" } } }) + "\\n");
    }
  }
});
`);
  chmodSync(path, 0o755);
  return path;
}

const sse = (frames: unknown[]) => new Response(frames.map((frame) => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } });
const answer = (text: string) => sse([
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text },
  { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 3, output_tokens: 2 },
    output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }] } },
]);
const catalog = () => new Response(JSON.stringify({ models: [{ slug: "gpt-fixture", display_name: "GPT Fixture", visibility: "list" }, { slug: "gpt-hidden", visibility: "hide" }] }), { status: 200 });

const instances: ProviderInstance[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function codexHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-chatgpt-chat-"));
  dirs.push(dir);
  vi.stubEnv("CODEX_HOME", dir);
  return dir;
}

async function create(codexCli?: string) {
  const instance = await ChatGptChatDriver.create({
    instanceId: "chatgptChat", displayName: undefined, enabled: true, environment: {},
    config: ChatGptChatDriver.decodeConfig(codexCli ? { codexCli } : {}),
  } as Parameters<typeof ChatGptChatDriver.create>[0]);
  instances.push(instance);
  return instance;
}

describe("ChatGPT sign-in chat on Codex's ChatGPT login", () => {
  it("sends each request to the Codex Responses endpoint with the login's token, workspace and this app's own name", async () => {
    const home = codexHome();
    const token = accessToken("first");
    codexLogin(home, token);
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/models?")) return catalog();
      calls.push({ url: href, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return answer("Hello.");
    }));
    const instance = await create();
    expect(await instance.generateText!("Say hello", { model: "gpt-fixture", maxOutputTokens: 40 })).toBe("Hello.");

    expect(calls[0]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(calls[0]!.headers.get("chatgpt-account-id")).toBe("acct-fixture");
    expect(calls[0]!.headers.get("originator")).toBe("openmausbot");
    expect(calls[0]!.body).toMatchObject({ model: "gpt-fixture", stream: true, store: false, instructions: "" });
    expect(calls[0]!.body).not.toHaveProperty("max_output_tokens");
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true, account: { email: "person@example.test" } });
  });

  it("lists the models the account may use, without hidden ones", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => catalog());
    expect(await codexCatalog(accessToken("t"), fetchMock)).toEqual({ default: "gpt-fixture", options: [{ id: "gpt-fixture", label: "GPT Fixture" }] });
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://chatgpt.com/backend-api/codex/models?client_version=99.0.0");
  });

  it("has Codex renew an expired login before the request, and sends only the renewed token", async () => {
    const home = codexHome();
    codexLogin(home, accessToken("expired", Math.floor(Date.now() / 1000) - 60));
    const renewed = accessToken("renewed");
    const bearers: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/models?")) return catalog();
      bearers.push(new Headers(init?.headers).get("authorization"));
      return answer("Renewed.");
    }));
    const instance = await create(fakeCodex(home, renewed));
    expect(await instance.generateText!("Hi", { model: "gpt-fixture" })).toBe("Renewed.");
    expect(bearers).toEqual([`Bearer ${renewed}`]);
  });

  it("reads as not set up, and sends nothing, once Codex is signed out", async () => {
    codexHome();
    const fetchMock = vi.fn<typeof fetch>(async () => answer("never"));
    vi.stubGlobal("fetch", fetchMock);
    const instance = await create();
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Connect ChatGPT on Codex") });
    const recorder = recordEvents(instance.adapter);
    const threadId = randomUUID();
    await instance.adapter.sendTurn({ threadId, text: "Hi", model: "gpt-fixture", integrations: {}, approvalMode: "full" } as SendTurnInput).catch(() => undefined);
    await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId).catch(() => undefined);
    recorder.stop();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says plan refusals in plain words", () => {
    expect(chatgptPlanRefusal(429, '{"error":{"code":"usage_limit_reached"}}')).toMatch(/usage limit/);
    expect(chatgptPlanRefusal(401, "{}")).toMatch(/Connect ChatGPT on Codex again/);
    expect(chatgptPlanRefusal(400, '{"error":{"code":"subscription_sharing_unsupported_capability","param":"max_output_tokens"}}')).toMatch(/does not support "max_output_tokens"/);
  });
});
