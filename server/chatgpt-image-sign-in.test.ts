import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { chatgptImageHeaders, chatgptImageSignIn, hostLoginLendable, imageSignInLookup, type ChatGptSignIn } from "./chatgpt-image-sign-in.ts";
import { IMAGE_TOOL_DEFINITIONS, withChatGptImages } from "./drivers/agents-image-tools.ts";
import { generateImage, imageGenerationReady, imageSlots, useChatGptImageSignIn } from "./image-generation.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const BASE = { imageGen: { primary: { provider: "chatgpt" as const } } };
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": claims })).toString("base64url")}.s`;
const imageResponse = () => new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }), { status: 200 });

function signedIn(token = "token-1", refresh: ChatGptSignIn["refresh"] = async () => {}, more: Partial<ChatGptSignIn> = {}): ChatGptSignIn {
  return { token, expired: false, accountId: "acct-1", home: "/codex-home", user: { subject: "user-a", email: "a@example.test" }, confirm: async () => true, refresh, ...more };
}

afterEach(() => useChatGptImageSignIn(() => null));

describe("ChatGPT sign-in images", () => {
  it("sends a generation to the Codex images API with the sign-in's bearer and workspace", async () => {
    useChatGptImageSignIn(() => signedIn());
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BASE, { prompt: "a fox", aspect: "16:9" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "chatgpt", model: "gpt-image-2", bytes: PNG });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/generations");
    const headers = init!.headers as Record<string, string>;
    expect(headers).toMatchObject({ authorization: "Bearer token-1", "ChatGPT-Account-ID": "acct-1", "content-type": "application/json", originator: "openmausbot" });
    expect(JSON.parse(String(init!.body))).toEqual({ model: "gpt-image-2", prompt: "a fox", size: "1536x1024", quality: "medium", n: 1, background: "opaque" });
  });

  it("asks for the quality chosen in Settings, low, medium or high, and medium when none is", async () => {
    useChatGptImageSignIn(() => signedIn());
    for (const quality of ["low", "high"] as const) {
      const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
      await generateImage({ imageGen: { ...BASE.imageGen, chatgptQuality: quality } }, { prompt: "a fox" }, { fetchImpl: fetchMock });
      expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toMatchObject({ quality });
    }
  });

  it("sends an edit, then any references, as data URLs to the edits route, and refuses markup", async () => {
    useChatGptImageSignIn(() => signedIn());
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const image = { bytes: PNG, mime: "image/png" };
    const logo = { bytes: Buffer.from("logo"), mime: "image/jpeg" };
    await generateImage(BASE, { prompt: "make it night", edit: { image }, references: [logo] }, { fetchImpl: fetchMock });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(JSON.parse(String(init!.body)).images).toEqual([
      { image_url: `data:image/png;base64,${PNG.toString("base64")}` },
      { image_url: `data:image/jpeg;base64,${Buffer.from("logo").toString("base64")}` },
    ]);
    await expect(generateImage(BASE, { prompt: "x", edit: { image, markup: image } }, { fetchImpl: fetchMock })).rejects.toThrow(/edits an image from words only/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("has Codex renew an expired login before the first request, and sends only the renewed token", async () => {
    let expired = true;
    const refresh = vi.fn(async () => { expired = false; });
    useChatGptImageSignIn(() => signedIn(expired ? "" : "fresh", refresh, { expired }));
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "chatgpt" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]![1]!.headers as Record<string, string>).authorization).toBe("Bearer fresh");
  });

  it("sends nothing when Codex cannot renew an expired login", async () => {
    useChatGptImageSignIn(() => signedIn("", async () => {}, { expired: true }));
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toMatchObject({ status: 401, neverStarted: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renews through Codex once on a 401 and retries with the new token", async () => {
    let token = "old";
    const refresh = vi.fn(async () => { token = "new"; });
    useChatGptImageSignIn(() => signedIn(token, refresh));
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(imageResponse());
    await expect(generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "chatgpt" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[1]![1]!.headers as Record<string, string>).authorization).toBe("Bearer new");
  });

  it("asks to sign in again when the renewal leaves the same token, and never shows it or the body", async () => {
    useChatGptImageSignIn(() => signedIn("secret-token"));
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("Bearer secret-token rejected", { status: 401 }));
    const failure = await generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock }).catch((error: Error) => error);
    expect(failure).toMatchObject({ status: 401, neverStarted: true });
    expect(String((failure as Error).message)).toMatch(/Sign in to Codex with ChatGPT again/);
    expect(String((failure as Error).message)).not.toContain("secret-token");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when Codex does not confirm the file's login is its current one", async () => {
    useChatGptImageSignIn(() => signedIn("token-1", async () => {}, { confirm: async () => false }));
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toMatchObject({ status: 401, neverStarted: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry under another account, another person in the same workspace, or another Codex home after a renewal", async () => {
    for (const changed of [{ accountId: "acct-2" }, { home: "/other-codex-home" }, { user: { subject: "user-b", email: "b@example.test" } },
      { user: null }, { accountId: null, user: { subject: "user-b", email: "b@example.test" } }] as Partial<ChatGptSignIn>[]) {
      let renewed = false;
      useChatGptImageSignIn(() => renewed ? signedIn("new", async () => {}, changed) : signedIn("old", async () => { renewed = true; }));
      const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 401 }));
      await expect(generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow(/another account/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("stops the renewal on cancel and sends nothing more", async () => {
    const cancel = new AbortController();
    let seen: AbortSignal | undefined;
    const refresh = vi.fn(async (signal?: AbortSignal) => { seen = signal; cancel.abort(); });
    useChatGptImageSignIn(() => signedIn("old", refresh));
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 401 }));
    await expect(generateImage(BASE, { prompt: "owl" }, { fetchImpl: fetchMock, signal: cancel.signal })).rejects.toThrow(/cancelled/);
    expect(seen?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names the plan's limit on a 429 and falls back to the backup", async () => {
    useChatGptImageSignIn(() => signedIn());
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "x-codex-imagegen-request-id": "req-42" } }))
      .mockResolvedValueOnce(imageResponse());
    const made = await generateImage({ imageGen: { ...BASE.imageGen, fallback: { provider: "openai" as const }, key: "openai-key" } }, { prompt: "owl" }, { fetchImpl: fetchMock });
    expect(made).toMatchObject({ provider: "openai", usedFallback: true });
    expect(made.baseError).toMatch(/ChatGPT plan's image limit.*\(request req-42\)$/);
  });

  it("is the default only when signed in with no image key, and is not ready signed out", () => {
    expect(imageSlots({}).primary.provider).toBe("openai");
    expect(imageGenerationReady(BASE)).toBe(false);
    useChatGptImageSignIn(() => signedIn());
    expect(imageSlots({}).primary).toEqual({ provider: "chatgpt", model: "gpt-image-2" });
    expect(imageSlots({ imageGen: { key: "openai-key" } }).primary.provider).toBe("openai");
    expect(imageGenerationReady(BASE)).toBe(true);
  });

  it("leaves a saved backup or a Custom setup ahead of the sign-in in Automatic", () => {
    useChatGptImageSignIn(() => signedIn());
    expect(imageSlots({ imageGen: { fallback: { provider: "custom", model: "m" }, customUrl: "https://images.example/v1" } })).toEqual({ primary: { provider: "openai", model: "gpt-image-2" }, fallback: { provider: "custom", model: "m" } });
    expect(imageSlots({ imageGen: { customApiKey: "custom-key" } }).primary.provider).toBe("openai");
    expect(imageSlots({ imageGen: { customUrl: "https://images.example/v1" } }).primary.provider).toBe("openai");
  });

  it("reads the residency and account from the token when auth.json has no account id", () => {
    const headers = chatgptImageHeaders({ token: jwt({ chatgpt_account_id: "acct-jwt", chatgpt_data_residency: "eu" }), accountId: null });
    expect(headers).toMatchObject({ "ChatGPT-Account-ID": "acct-jwt", "x-openai-internal-codex-residency": "eu" });
  });
});

describe("reading the Codex login", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const home = (auth: object | null) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-chatgpt-images-"));
    dirs.push(dir);
    if (auth) writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
    return dir;
  };

  const chatgptFile = (email = "ada@example.com") => ({ auth_mode: "chatgpt", tokens: { access_token: "tok", account_id: "acct", id_token: `h.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.s` } });
  const codexAt = (dir: string) => ({ codex: { driver: "codex", environment: { CODEX_HOME: dir } } }) as never;

  it("finds Codex's own ChatGPT login and skips an API-key login and a ChatGPT plan signed in through OpenMausBot", () => {
    const codexHome = home(chatgptFile());
    expect(chatgptImageSignIn(codexAt(codexHome), {})).toMatchObject({ token: "tok", accountId: "acct", home: codexHome });
    expect(chatgptImageSignIn(codexAt(home({ OPENAI_API_KEY: "sk-x", tokens: null })), {})).toBeNull();
    expect(chatgptImageSignIn({ chatgpt: { driver: "codex", config: { authMode: "chatgpt-plan" }, environment: { CODEX_HOME: codexHome } } } as never, {})).toBeNull();
  });

  it("keeps an expired login, by the file's expiry or the token's exp, so Codex can renew it", () => {
    const past = Math.floor(Date.now() / 1000) - 60;
    const byField = home({ ...chatgptFile(), tokens: { ...chatgptFile().tokens, expires_at: new Date(past * 1000).toISOString() } });
    expect(chatgptImageSignIn(codexAt(byField), {})).toMatchObject({ expired: true, home: byField });
    const byExp = home({ ...chatgptFile(), tokens: { ...chatgptFile().tokens, access_token: `h.${Buffer.from(JSON.stringify({ exp: past })).toString("base64url")}.s` } });
    expect(chatgptImageSignIn(codexAt(byExp), {})).toMatchObject({ expired: true });
    expect(chatgptImageSignIn(codexAt(home(chatgptFile())), {})).toMatchObject({ expired: false });
  });

  it("skips a file Codex may not be using: a keyring or auto credential store, or an API-key login with old tokens", () => {
    for (const store of ['"keyring"', "'auto'", '"ephemeral"']) {
      const dir = home(chatgptFile());
      writeFileSync(join(dir, "config.toml"), `model = "gpt-5"\ncli_auth_credentials_store = ${store}\n`);
      expect(chatgptImageSignIn(codexAt(dir), {})).toBeNull();
    }
    const fileStore = home(chatgptFile());
    writeFileSync(join(fileStore, "config.toml"), 'cli_auth_credentials_store = "file" # default\n');
    expect(chatgptImageSignIn(codexAt(fileStore), {})).not.toBeNull();
    expect(chatgptImageSignIn(codexAt(home({ ...chatgptFile(), auth_mode: "apikey" })), {})).toBeNull();
  });

  it("confirms only when Codex itself names the file's account", async () => {
    const dir = home(chatgptFile("Ada@Example.com"));
    const asked: unknown[] = [];
    const answer = (email: string | null) => async (...args: unknown[]) => { asked.push(args[4]); return email; };
    const signal = new AbortController().signal;
    await expect(chatgptImageSignIn(codexAt(dir), {}, answer("ada@example.com"))!.confirm(signal)).resolves.toBe(true);
    await expect(chatgptImageSignIn(codexAt(dir), {}, answer("bob@example.com"))!.confirm()).resolves.toBe(false);
    await expect(chatgptImageSignIn(codexAt(dir), {}, answer(null))!.confirm()).resolves.toBe(false);
    expect(asked[0]).toBe(signal);
  });
});

describe("whose computer may lend its login", () => {
  it("never lends the host's login to a hosted workspace without a model policy, or to a Team Cloud", () => {
    expect(hostLoginLendable({ hostedWorkspace: true, cloudTeam: false, hostedModels: false })).toBe(false);
    expect(hostLoginLendable({ hostedWorkspace: false, cloudTeam: true, hostedModels: false })).toBe(false);
    expect(hostLoginLendable({ hostedWorkspace: false, cloudTeam: false, hostedModels: true })).toBe(false);
    expect(hostLoginLendable({ hostedWorkspace: false, cloudTeam: false, hostedModels: false })).toBe(true);
  });
});

describe("the chatgptSignIn switch", () => {
  it("reads no login while it is off, and the login on every lookup while it is on", () => {
    let on = false, reads = 0;
    const login = { token: "fixture-token" } as ChatGptSignIn;
    const lookup = imageSignInLookup(() => ({ switchedOn: on, shared: false }), () => { reads += 1; return login; });
    expect(lookup()).toBeNull();
    expect(reads).toBe(0);
    on = true;
    expect(lookup()).toBe(login);
    expect(reads).toBe(1);
  });

  it("leaves the image tools as the release before it sends them while off, and names the sign-in only when on", () => {
    const edit = IMAGE_TOOL_DEFINITIONS.find((tool) => tool.name === "edit_image")!;
    const generate = IMAGE_TOOL_DEFINITIONS.find((tool) => tool.name === "generate_image")!;
    expect(edit.description).toContain("Needs GPT-Image-2.6 on OpenAI.");
    expect(JSON.stringify(generate)).not.toContain("chatgpt");
    expect(withChatGptImages(edit).description).toContain("on OpenAI or ChatGPT sign-in.");
    expect((withChatGptImages(generate).inputSchema.properties.provider as { enum: string[] }).enum).toEqual(["openai", "xai", "gemini", "openrouter", "higgsfield", "chatgpt", "custom"]);
  });
});

describe("a server with more than one person", () => {
  it("never lends the host's login once someone else can sign in, checked on every lookup", () => {
    let shared = false, reads = 0;
    const lookup = imageSignInLookup(() => ({ switchedOn: true, shared }), () => { reads += 1; return { token: "fixture-token" } as ChatGptSignIn; });
    expect(lookup()).not.toBeNull();
    shared = true;
    expect(lookup()).toBeNull();
    expect(reads).toBe(1);
  });
});
