// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  config: null as null | { team?: { id: string; name: string } },
  bots: [] as Array<{ id: string; name: string; hidden?: boolean; mcpServers?: string[] }>,
  servers: [] as Array<Record<string, unknown>>,
  sharedHeaders: {} as Record<string, Record<string, string>>,
  personalMcp: [] as string[],
  personalKeys: {} as Record<string, string>,
  test: { ok: true, tools: [{ name: "a" }, { name: "b" }], total: 12 } as Record<string, unknown>,
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config, bots: fixture.bots }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/app-links", () => ({ openExternalLink: vi.fn(async () => {}) }));
vi.mock("@/lib/mcp-servers", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/mcp-servers")>()), updateMcpServers: vi.fn() }));

import { emptyDraft, signsInByPerson } from "./mcp-draft";
import { McpServersPanel, SWITCH_SETTLE_MS } from "./McpServersPanel";

const ID = "id-7f3a9c2e1b.access";
const SECRET = "secret-9d8e7f6a5b4c3d2e1f";
const GATEWAY = `claude mcp add --transport http my-mcp https://mcp.example.com/route \\
  --header "CF-Access-Client-Id: $CF_ID" \\
  --header "CF-Access-Client-Secret: $CF_SECRET"`;

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve(); });
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
const click = async (label: string) => { await act(async () => button(label)!.click()); await settle(); };
const type = async (selector: string, value: string) => {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};
const chooseBots = async (mode: string) => {
  const label = [...host.querySelectorAll("[data-mcp-add-access] label")].find((element) => element.textContent?.startsWith(mode))!;
  await act(async () => label.querySelector("input")!.click());
  await settle();
};
const calls = (method: string, path?: string) => fixture.api.mock.calls
  .filter(([url, init]) => ((init as RequestInit | undefined)?.method ?? "GET") === method && (!path || url === path))
  .map(([url, init]) => ({ url: url as string, body: (init as RequestInit | undefined)?.body ? JSON.parse(String((init as RequestInit).body)) : undefined }));

beforeEach(async () => {
  vi.clearAllMocks();
  setLocale("en");
  fixture.config = null;
  fixture.bots = [];
  fixture.servers = [];
  fixture.sharedHeaders = {};
  fixture.personalMcp = [];
  fixture.personalKeys = {};
  fixture.test = { ok: true, tools: [{ name: "a" }, { name: "b" }], total: 12 };
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "GET" && path === "/api/mcp/servers") return { servers: fixture.servers };
    if (method === "GET" && path === "/api/team/my-connections") return { mcp: fixture.personalMcp.map((name) => ({ name })) };
    if (method === "POST" && path === "/api/mcp/servers") {
      fixture.sharedHeaders[body.name] = body.headers ?? {};
      fixture.servers = [...fixture.servers, { name: body.name, ...(body.command ? { command: body.command, args: body.args, envKeys: [] } : { type: body.type, url: body.url, headerKeys: Object.keys(body.headers ?? {}) }), enabled: false }];
      return { servers: fixture.servers };
    }
    if (method === "POST" && path.endsWith("/test")) return fixture.test;
    if (method === "PATCH") {
      const name = decodeURIComponent(path.split("/").at(-1)!);
      fixture.servers = fixture.servers.map((server) => server.name === name ? { ...server, enabled: body.enabled } : server);
      return { servers: fixture.servers };
    }
    if (method === "PUT" && path.startsWith("/api/mcp/servers/")) {
      const name = decodeURIComponent(path.split("/").at(-1)!);
      fixture.sharedHeaders[name] = body.headers ?? {};
      fixture.servers = fixture.servers.map((server) => server.name === name ? { ...server, headerKeys: Object.keys(body.headers ?? {}), enabled: body.enabled } : server);
      return { servers: fixture.servers };
    }
    if (method === "PUT" && path === "/api/team/connection-scopes") {
      fixture.personalMcp = body.scope === "person" ? [body.id] : fixture.personalMcp.filter((name: string) => name !== body.id);
      return { scopes: { apps: [], mcp: fixture.personalMcp } };
    }
    if (method === "PUT" && path.startsWith("/api/team/my-connections/mcp/")) {
      fixture.personalKeys[decodeURIComponent(path.split("/").at(-2)!)] = body.value;
      return { ok: true };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(() => McpServersPanel())));
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("Adding an MCP server from one paste box", () => {
  it("reads a pasted claude mcp add command, asks only for the two variables, then saves, connects and turns it on", async () => {
    await click("Add server");
    expect(host.querySelector("[data-mcp-editor] input")).toBeNull();
    await type("textarea[aria-label='Server link or setup command']", GATEWAY);
    expect(host.textContent).toContain("Ready to add my-mcp (mcp.example.com).");
    expect(host.textContent).toContain("Paste the real value of CF_ID here: the command used a variable from your terminal.");
    expect(host.textContent).toContain("Paste the real value of CF_SECRET here: the command used a variable from your terminal.");
    expect([...host.querySelectorAll("[data-mcp-editor] input")].map((input) => [input.getAttribute("aria-label"), input.getAttribute("type")]))
      .toEqual([["CF-Access-Client-Id", "password"], ["CF-Access-Client-Secret", "password"]]);

    await click("Add");
    expect(host.querySelector("[data-mcp-editor] [role=alert]")?.textContent).toBe("Fill in CF-Access-Client-Id, or remove it.");
    expect(calls("POST", "/api/mcp/servers")).toEqual([]);

    await type("input[aria-label='CF-Access-Client-Id']", ID);
    await type("input[aria-label='CF-Access-Client-Secret']", SECRET);
    await click("Add");

    expect(calls("POST", "/api/mcp/servers")).toEqual([{ url: "/api/mcp/servers", body: {
      name: "my-mcp", type: "http", url: "https://mcp.example.com/route", headers: { "CF-Access-Client-Id": ID, "CF-Access-Client-Secret": SECRET },
    } }]);
    expect(calls("POST", "/api/mcp/servers/my-mcp/test")).toHaveLength(1);
    expect(calls("PATCH", "/api/mcp/servers/my-mcp")).toEqual([{ url: "/api/mcp/servers/my-mcp", body: { enabled: true } }]);
    expect(host.querySelector("[data-mcp-editor]")).toBeNull();
    expect(host.textContent).toContain("Connected: 12 tools");
    expect(host.querySelector('[role="switch"][aria-label="Turn my-mcp off"]')?.getAttribute("aria-checked")).toBe("true");
    expect(host.innerHTML).not.toContain(SECRET);
    expect(calls("PUT")).toEqual([]);
  });

  it("saves a server for selected bots with the entry itself, and adds one for every bot as before", async () => {
    fixture.bots = [{ id: "ps", name: "Personal Shopper" }, { id: "seller", name: "Seller" }];
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.vinted.example/mcp");
    expect(host.querySelector("[data-mcp-add-access]")).not.toBeNull();
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[0]?.body).toEqual({ name: "vinted", type: "http", url: "https://mcp.vinted.example/mcp", headers: {} });

    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.other.example/mcp");
    await act(async () => ([...host.querySelectorAll("[data-mcp-add-access] label")].find((element) => element.textContent?.startsWith("Selected bots"))!.querySelector("input") as HTMLInputElement).click());
    await click("Add");
    expect(host.querySelector("[data-mcp-editor] [role=alert]")?.textContent).toBe("Tick at least one bot, or choose No bots.");
    expect(calls("POST", "/api/mcp/servers")).toHaveLength(1);
    await act(async () => (host.querySelector('[data-mcp-bot-row="ps"] input') as HTMLInputElement).click());
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[1]?.body).toEqual({ name: "other", type: "http", url: "https://mcp.other.example/mcp", headers: {}, access: { mode: "selected", bots: ["ps"] } });
  });

  it("says which bots with a fixed list a new server leaves out, and adds it to their lists only when All bots is chosen", async () => {
    fixture.bots = [{ id: "ps", name: "Personal Shopper" }, { id: "seller", name: "Seller", mcpServers: ["notes"] }];
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.vinted.example/mcp");
    expect([...host.querySelectorAll<HTMLInputElement>('[data-mcp-add-access] input[type="radio"]')].map((radio) => radio.checked)).toEqual([false, false, false]);
    expect(host.querySelector("[data-mcp-current]")?.textContent).toBe("Without a choice, every bot gets it except those with a fixed list: Seller. Choose All bots to add it to their lists too.");
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[0]?.body).not.toHaveProperty("access");

    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.other.example/mcp");
    await chooseBots("All bots");
    expect(host.querySelector("[data-mcp-current]")).toBeNull();
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[1]?.body.access).toEqual({ mode: "all" });
  });

  it("says a saved server it can't reach is saved but off, and why, and turns it on from Try again", async () => {
    fixture.test = { ok: false, error: "Could not reach this address. Check the URL and your network.", reason: "unreachable" };
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.acme.example/mcp");
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[0]?.body).toEqual({ name: "acme", type: "http", url: "https://mcp.acme.example/mcp", headers: {} });
    expect(calls("PATCH")).toEqual([]);
    expect(host.textContent).toContain("Saved, but off: the test failed. Could not reach this address. Check the URL and your network. Your bots can use it once it's on.");
    expect(host.querySelector('[role="switch"][aria-label="Turn acme on"]')?.getAttribute("aria-checked")).toBe("false");
    expect(button("Fix the keys")).toBeUndefined();

    fixture.test = { ok: true, tools: [{ name: "search" }] };
    await click("Try again");
    expect(calls("PATCH", "/api/mcp/servers/acme")).toEqual([{ url: "/api/mcp/servers/acme", body: { enabled: true } }]);
    expect(host.textContent).toContain("Connected: 1 tool");
  });

  it("says which keys a gateway refused, by name only, and Fix the keys asks for just those values and tests again", async () => {
    fixture.test = { ok: false, error: "The server didn't accept the keys (HTTP 403). Check the header values.", reason: "keys", status: 403 };
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", GATEWAY);
    await type("input[aria-label='CF-Access-Client-Id']", ID);
    await type("input[aria-label='CF-Access-Client-Secret']", "wrong-secret-value");
    await click("Add");
    expect(host.textContent).toContain(
      "Saved, but off: the test failed. The server didn't accept the keys (HTTP 403). Check the values of CF-Access-Client-Id and CF-Access-Client-Secret. Your bots can use it once it's on.");
    expect(button("Try again")).toBeUndefined();
    expect(host.innerHTML).not.toContain("wrong-secret-value");
    expect(host.innerHTML).not.toContain(ID);

    await click("Fix the keys");
    const editor = host.querySelector("[data-mcp-editor]")!;
    expect(editor.textContent).toContain("Fix the keys for my-mcp");
    expect([...editor.querySelectorAll("input")].map((input) => [input.getAttribute("aria-label"), input.type, input.value, input.placeholder])).toEqual([
      ["CF-Access-Client-Id", "password", "", "Paste the new value"],
      ["CF-Access-Client-Secret", "password", "", "Paste the new value"],
    ]);
    expect(editor.querySelector("textarea")).toBeNull();

    fixture.test = { ok: true, tools: [{ name: "a" }], total: 12 };
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "PUT" ? { servers: fixture.servers } : previous(path, init));
    await type("input[aria-label='CF-Access-Client-Secret']", SECRET);
    await click("Save");
    expect(calls("PUT", "/api/mcp/servers/my-mcp")[0]?.body).toEqual({
      type: "http", url: "https://mcp.example.com/route", headers: { "CF-Access-Client-Id": true, "CF-Access-Client-Secret": SECRET }, enabled: false,
    });
    expect(calls("POST", "/api/mcp/servers/my-mcp/test")).toHaveLength(2);
    expect(calls("PATCH", "/api/mcp/servers/my-mcp")).toEqual([{ url: "/api/mcp/servers/my-mcp", body: { enabled: true } }]);
    expect(host.textContent).toContain("Connected: 12 tools");
  });

  it("offers a key row to a server that refused without one, and no button for an error a retry can't fix", async () => {
    fixture.test = { ok: false, error: "The server didn't accept the keys (HTTP 401). Check the header values.", reason: "keys", status: 401 };
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.acme.example/mcp");
    await click("Add");
    expect(host.textContent).toContain("The server didn't let it in (HTTP 401). It probably needs a key: add it with Fix the keys.");
    await click("Fix the keys");
    expect([...host.querySelectorAll("[data-mcp-editor] input")].map((input) => input.getAttribute("aria-label"))).toEqual(["Header name", "Value"]);
    await click("Cancel");

    fixture.test = { ok: false, error: "The server did not return a valid MCP tools list." };
    await click("Test");
    expect(host.textContent).toContain("Couldn't connect, so it stays off. The server did not return a valid MCP tools list.");
    expect(button("Try again")).toBeUndefined();
    expect(button("Fix the keys")).toBeUndefined();
  });

  it("says plainly when the paste isn't a server, and keeps Add off", async () => {
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "please help me connect my server");
    expect(host.querySelector("[data-mcp-editor] [role=alert]")?.textContent).toBe(
      "That doesn't look like a server link or a setup command. Check you copied all of it, or fill it in yourself under Edit details.");
    expect(button("Add")?.disabled).toBe(true);
  });

  it("opens a saved server with its header names and no values, and keeps the saved ones on Save", async () => {
    fixture.servers = [{ name: "gate", type: "http", url: "https://mcp.example.com/route", headerKeys: ["CF-Access-Client-Id", "CF-Access-Client-Secret"], enabled: false }];
    fixture.api.mockImplementationOnce(async () => ({ servers: fixture.servers }));
    await act(async () => button("Add server")!.parentElement!.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "PUT" ? { servers: fixture.servers } : previous(path, init));
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit gate']")!.click());
    await settle();
    const values = [...host.querySelectorAll<HTMLInputElement>("[data-mcp-editor] input[type=password]")];
    expect(values.map((input) => [input.getAttribute("aria-label"), input.value, input.placeholder])).toEqual([
      ["CF-Access-Client-Id", "", "Saved · leave blank to keep it"],
      ["CF-Access-Client-Secret", "", "Saved · leave blank to keep it"],
      [null, "", "Optional, for a confidential app"],
    ]);
    await type("input[aria-label='CF-Access-Client-Secret']", "rotated-secret");
    await click("Save");
    expect(calls("PUT", "/api/mcp/servers/gate")[0]?.body).toEqual({
      type: "http", url: "https://mcp.example.com/route", headers: { "CF-Access-Client-Id": true, "CF-Access-Client-Secret": "rotated-secret" }, enabled: false,
    });
    expect(calls("PATCH", "/api/mcp/servers/gate")).toEqual([{ url: "/api/mcp/servers/gate", body: { enabled: true } }]);
  });
});

describe("Adding an MCP server on a Team Cloud", () => {
  beforeEach(() => { fixture.config = { team: { id: "team-1", name: "Acme" } }; });

  it("says everyone on the team can use it, and offers Only for me only for a server with one key", async () => {
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", GATEWAY.replace("$CF_ID", ID).replace("$CF_SECRET", SECRET));
    expect(host.querySelector("[data-mcp-team-scope]")?.textContent).toBe("Everyone on your team can use this.");
    expect(host.querySelector("[data-mcp-team-scope] input")).toBeNull();
    await click("Add");
    expect(calls("PUT")).toEqual([]);
  });

  it("offers no choice of bots, and sends none, for a server each person connects on their own", async () => {
    fixture.bots = [{ id: "ps", name: "Personal Shopper" }];
    const offered = () => host.querySelector("[data-mcp-add-access]") !== null;
    const onlyMe = async () => { await act(async () => host.querySelector<HTMLInputElement>("[data-mcp-team-scope] input[type=checkbox]")!.click()); await settle(); };
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", 'claude mcp add --transport http mail https://mail.example.com/mcp -H "X-Api-Key: $MAIL_KEY"');
    await type("input[aria-label='X-Api-Key']", "mail-key-12345");
    expect(offered()).toBe(false);
    await onlyMe();
    expect(offered(), "with the team's own key").toBe(true);
    await chooseBots("No bots");
    await onlyMe();
    expect(offered()).toBe(false);
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[0]?.body).toEqual({ name: "mail", type: "http", url: "https://mail.example.com/mcp", headers: { "X-Api-Key": "" } });

    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "claude mcp add --transport http corp https://corp.example.com/mcp --client-id corp-app");
    expect(offered(), "each person signs in to it").toBe(false);
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[1]?.body).toMatchObject({ name: "corp", oauth: { clientId: "corp-app" } });
    expect(calls("POST", "/api/mcp/servers")[1]?.body).not.toHaveProperty("access");
  });

  it.each([["offline_access", true], [" , ", false]])("counts a server with only the scopes %j as one each person signs in to: %s", (oauthScopes, own) => {
    expect(signsInByPerson({ ...emptyDraft(), transport: "remote", oauthScopes })).toBe(own);
  });

  it("sends the choice of bots with the team's servers of a paste, never with one each person signs in to", async () => {
    fixture.bots = [{ id: "ps", name: "Personal Shopper" }];
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']",
      "claude mcp add --transport http corp https://corp.example.com/mcp --client-id corp-app\nclaude mcp add --transport http wiki https://wiki.example.com/mcp");
    await chooseBots("No bots");
    await click("Add");
    expect(calls("POST", "/api/mcp/servers").map(({ body }) => [body.name, body.access])).toEqual([["corp", undefined], ["wiki", { mode: "none" }]]);
  });

  it.each(["Authorization", "X-Api-Key"])("keeps %s as this person's own when it's Only for me", async (header) => {
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", `claude mcp add --transport http mail https://mail.example.com/mcp -H "${header}: Bearer $MAIL_KEY"`);
    await type(`input[aria-label='${header}']`, "mail-key-12345");
    expect(host.querySelector<HTMLInputElement>("[data-mcp-team-scope] input[type=checkbox]")!.checked, "each person's own unless the admin says the team's").toBe(true);
    expect(host.querySelector("[data-mcp-team-scope]")?.textContent).toContain("Only you can use this. Teammates can add their own key from their team page.");
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[0]?.body.headers).toEqual({ [header]: "" });
    expect(calls("PUT")).toEqual([
      { url: "/api/team/connection-scopes", body: { kind: "mcp", id: "mail", scope: "person" } },
      { url: "/api/team/my-connections/mcp/mail/key", body: { value: "Bearer mail-key-12345", url: "https://mail.example.com/mcp" } },
      { url: "/api/mcp/servers/mail", body: { type: "http", url: "https://mail.example.com/mcp", headers: { [header]: "" }, enabled: false } },
    ]);
    expect(fixture.sharedHeaders.mail).toEqual({ [header]: "" });
    expect(calls("POST", "/api/mcp/servers/mail/test")).toHaveLength(1);
    expect(fixture.servers).toEqual([expect.objectContaining({ name: "mail", enabled: true })]);
    expect(host.textContent).toContain(`Headers saved: ${header}`);
    expect(host.textContent).toContain("Connected: 12 tools");
    fixture.test = { ok: false, error: "Could not reach this address.", reason: "unreachable" };
    await click("Test");
    fixture.test = { ok: true, tools: [{ name: "a" }], total: 12 };
    await click("Try again");
    expect(calls("POST", "/api/mcp/servers/mail/test")).toHaveLength(3);
    expect(fixture.sharedHeaders.mail).toEqual({ [header]: "" });
    expect(host.textContent).toContain("Connected: 12 tools");
  });

  it.each([
    ["edit", "Authorization"], ["edit", "X-Api-Key"],
    ["fix", "Authorization"], ["fix", "X-Api-Key"],
  ])("keeps a replacement personal key private on %s with %s", async (action, header) => {
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", `claude mcp add --transport http mail https://mail.example.com/mcp -H "${header}: Bearer $MAIL_KEY"`);
    await type(`input[aria-label='${header}']`, "mail-key-12345");
    if (action === "fix") fixture.test = { ok: false, reason: "keys", status: 401 };
    await click("Add");
    fixture.api.mockClear();
    if (action === "fix") await click("Fix the keys");
    else await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    await type(`input[aria-label='${header}']`, "Bearer replacement-key-67890");
    fixture.test = { ok: true, tools: [{ name: "read_inbox" }] };
    await click("Save");

    expect(calls("PUT", "/api/mcp/servers/mail")[0]?.body.headers).toEqual({ [header]: "" });
    expect(calls("PUT", "/api/team/my-connections/mcp/mail/key")).toEqual([
      { url: "/api/team/my-connections/mcp/mail/key", body: { value: "Bearer replacement-key-67890", url: "https://mail.example.com/mcp" } },
    ]);
    expect(fixture.sharedHeaders.mail).toEqual({ [header]: "" });
    expect(fixture.personalKeys.mail).toBe("Bearer replacement-key-67890");
    const writes = fixture.api.mock.calls.map(([path]) => path);
    expect(writes.indexOf("/api/team/my-connections/mcp/mail/key")).toBeLessThan(writes.indexOf("/api/mcp/servers/mail/test"));
    expect(calls("POST", "/api/mcp/servers/mail/test")).toHaveLength(1);
    expect(host.textContent).toContain("Connected: 1 tool");
    expect(host.querySelector("[data-mcp-editor]")).toBeNull();
  });

  it.each(["edit", "fix"])("shows the URL conflict and keeps the editor open on %s", async (action) => {
    fixture.servers = [{ name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: ["Authorization"], enabled: true }];
    fixture.personalMcp = ["mail"];
    fixture.personalKeys.mail = "Bearer kept-key-12345";
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    if (action === "fix") {
      fixture.test = { ok: false, reason: "keys", status: 401 };
      await click("Test");
      await click("Fix the keys");
    } else {
      await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    }
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team/my-connections/mcp/mail/key") throw new Error("The MCP server address changed. Reload the server and try again.");
      return previous(path, init);
    });
    await type("input[aria-label='Authorization']", "Bearer replacement-key-67890");
    fixture.api.mockClear();
    await click("Save");

    expect(host.textContent).toContain("The MCP server address changed. Reload the server and try again.");
    expect(host.querySelector("[data-mcp-editor]")).not.toBeNull();
    expect(fixture.personalKeys.mail).toBe("Bearer kept-key-12345");
    expect(calls("POST")).toEqual([]);
  });

  it.each(["Authorization", "X-Api-Key"])("keeps an OAuth-to-key edit private with %s", async (header) => {
    fixture.servers = [{
      name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: [], enabled: true,
      oauth: { clientId: "fixture-client-id", scopes: [], clientSecretConfigured: false, redirectUri: "https://cloud.example.com/callback" },
    }];
    fixture.sharedHeaders.mail = {};
    fixture.personalMcp = ["mail"];
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    await type("input[value='fixture-client-id']", "");
    await type("input[aria-label='Header name']", header);
    await type(`input[aria-label='${header}']`, "Bearer converted-personal-key");
    await click("Save");

    expect(calls("PUT", "/api/mcp/servers/mail")).toEqual([{
      url: "/api/mcp/servers/mail",
      body: { type: "http", url: "https://mail.example.com/mcp", headers: { [header]: "" }, enabled: true },
    }]);
    expect(fixture.sharedHeaders.mail).toEqual({ [header]: "" });
    expect(fixture.personalKeys.mail).toBe("Bearer converted-personal-key");
    expect(host.textContent).toContain("Connected: 12 tools");
    expect(host.querySelector("[data-mcp-editor]")).toBeNull();
  });

  it("shows the sign-in app's return address, copies it, and saves an edited one", async () => {
    // The return address field and Copy are Advanced-mode controls.
    setAdvancedMode(true);
    onTestFinished(() => setAdvancedMode(false));
    fixture.servers = [{
      name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: [], enabled: true,
      oauth: { clientId: "fixture-client-id", scopes: [], clientSecretConfigured: false, redirectUri: "https://maus.example/mcp-oauth/callback", redirectUriDefault: false },
    }];
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    await settle();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await click("Copy");
    expect(writeText).toHaveBeenCalledWith("https://maus.example/mcp-oauth/callback");

    const field = "input[placeholder='https://maus.example/mcp-oauth/callback']";
    expect(host.querySelector<HTMLInputElement>(field)!.value).toBe("https://maus.example/mcp-oauth/callback");
    await type(field, "https://new.example/mcp-oauth/callback");
    await click("Save");
    expect(calls("PUT", "/api/mcp/servers/mail")[0]!.body).toMatchObject({
      oauth: { clientId: "fixture-client-id", redirectUri: "https://new.example/mcp-oauth/callback" },
    });
  });

  it.each([
    ["edit", ""], ["fix", ""],
    ["edit", "Bearer replacement-key"], ["fix", "Bearer replacement-key"],
  ])("preserves a personal multi-header configuration on %s with first value '%s'", async (action, value) => {
    fixture.servers = [{ name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: ["Authorization", "X-Tenant"], enabled: true }];
    fixture.sharedHeaders.mail = { Authorization: "", "X-Tenant": "" };
    fixture.personalMcp = ["mail"];
    fixture.personalKeys.mail = "Bearer kept-key-12345";
    const original = structuredClone(fixture.servers);
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    if (action === "fix") {
      fixture.test = { ok: false, reason: "keys", status: 401 };
      await click("Test");
      await click("Fix the keys");
    } else {
      await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    }
    if (value) await type("input[aria-label='Authorization']", value);
    await type("input[aria-label='X-Tenant']", "new-tenant");
    fixture.api.mockClear();
    await click("Save");

    expect(calls("PUT")).toEqual([]);
    expect(calls("POST")).toEqual([]);
    expect(fixture.servers).toEqual(original);
    expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "", "X-Tenant": "" });
    expect(fixture.personalKeys.mail).toBe("Bearer kept-key-12345");
    expect(host.textContent).toContain("Personal MCP connections support one header. Remove the extra headers before saving.");
    expect(host.querySelector("[data-mcp-editor]")).not.toBeNull();
  });

  it("keeps a saved personal key when an edit leaves its value blank", async () => {
    fixture.servers = [{ name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: ["Authorization"], enabled: true }];
    fixture.sharedHeaders.mail = { Authorization: "" };
    fixture.personalMcp = ["mail"];
    fixture.personalKeys.mail = "Bearer kept-key-12345";
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    await click("Save");

    expect(calls("PUT", "/api/mcp/servers/mail")[0]?.body.headers).toEqual({ Authorization: "" });
    expect(calls("PUT", "/api/team/my-connections/mcp/mail/key")).toEqual([]);
    expect(fixture.personalKeys.mail).toBe("Bearer kept-key-12345");
  });

  it("keeps a replacement personal key private when scopes are typed without a client ID", async () => {
    fixture.servers = [{ name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: ["Authorization"], enabled: true }];
    fixture.sharedHeaders.mail = { Authorization: "" };
    fixture.personalMcp = ["mail"];
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    await type("input[aria-label='Authorization']", "Bearer replacement-key-67890");
    await type("input[placeholder='offline_access api://my-app/mcp.read']", "mail.read");
    await click("Save");

    expect(calls("PUT", "/api/mcp/servers/mail")[0]?.body).toMatchObject({ headers: { Authorization: "" }, oauth: { scopes: ["mail.read"] } });
    expect(calls("PUT", "/api/team/my-connections/mcp/mail/key")).toEqual([
      { url: "/api/team/my-connections/mcp/mail/key", body: { value: "Bearer replacement-key-67890", url: "https://mail.example.com/mcp" } },
    ]);
    expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "" });
    expect(fixture.personalKeys.mail).toBe("Bearer replacement-key-67890");
  });

  it("still writes replacement team keys to shared headers", async () => {
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", 'claude mcp add --transport http mail https://mail.example.com/mcp -H "Authorization: Bearer $MAIL_KEY"');
    await type("input[aria-label='Authorization']", "team-key-12345");
    await act(async () => host.querySelector<HTMLInputElement>("[data-mcp-team-scope] input[type=checkbox]")!.click());
    await settle();
    expect(host.querySelector("[data-mcp-team-scope]")?.textContent).toContain("Everyone on your team can use this.");
    await click("Add");
    expect(calls("POST", "/api/mcp/servers")[0]?.body.headers).toEqual({ Authorization: "Bearer team-key-12345" });
    expect(calls("PUT", "/api/team/connection-scopes")).toEqual([{ url: "/api/team/connection-scopes", body: { kind: "mcp", id: "mail", scope: "team" } }]);
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    await type("input[aria-label='Authorization']", "Bearer replacement-team-key");
    await click("Save");

    expect(calls("PUT", "/api/mcp/servers/mail")[0]?.body.headers).toEqual({ Authorization: "Bearer replacement-team-key" });
    expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "Bearer replacement-team-key" });
    expect(calls("PUT", "/api/team/my-connections/mcp/mail/key")).toEqual([]);
  });

  it.each([
    ["edit", "403 Forbidden"], ["fix", "403 Forbidden"],
    ["edit", "Network request failed"], ["fix", "Network request failed"],
  ])("saves a known team key on %s without a personal lookup that would fail with %s", async (action, failure) => {
    fixture.servers = [{ name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: ["Authorization"], enabled: true, scope: "team" }];
    fixture.sharedHeaders.mail = { Authorization: "Bearer team-key-12345" };
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/team/my-connections") throw new Error(failure);
      return previous(path, init);
    });
    if (action === "fix") {
      fixture.test = { ok: false, reason: "keys", status: 401 };
      await click("Test");
      await click("Fix the keys");
    } else {
      await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
    }
    await type("input[aria-label='Authorization']", "Bearer replacement-team-key");
    fixture.test = { ok: true, tools: [{ name: "read_inbox" }] };
    await click("Save");

    expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "Bearer replacement-team-key" });
    expect(calls("GET", "/api/team/my-connections")).toEqual([]);
    expect(calls("PUT", "/api/team/my-connections/mcp/mail/key")).toEqual([]);
    expect(host.querySelector("[data-mcp-editor]")).toBeNull();
    expect(host.textContent).toContain("Connected: 1 tool");
  });

  it.each([
    [undefined, "/api/team/my-connections"], ["person", "/api/team/my-connections"],
    [undefined, "/api/team/my-connections/mcp/mail/key"], ["person", "/api/team/my-connections/mcp/mail/key"],
  ])(
    "does not share a replacement key or test the connection with scope %s when %s fails", async (scope, failedPath) => {
      fixture.servers = [{ name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: ["Authorization"], enabled: true, scope }];
      fixture.sharedHeaders.mail = { Authorization: "" };
      fixture.personalMcp = ["mail"];
      fixture.personalKeys.mail = "Bearer kept-key-12345";
      await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
      await settle();
      const previous = fixture.api.getMockImplementation()!;
      fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === failedPath) throw new Error("Personal connection unavailable.");
        return previous(path, init);
      });
      await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Edit mail']")!.click());
      await type("input[aria-label='Authorization']", "Bearer replacement-key-67890");
      await click("Save");

      expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "" });
      expect(fixture.personalKeys.mail).toBe("Bearer kept-key-12345");
      expect(calls("PUT", "/api/mcp/servers/mail").every(({ body }) => body.headers.Authorization === "")).toBe(true);
      expect(calls("POST", "/api/mcp/servers/mail/test")).toEqual([]);
      expect(host.textContent).toContain("Personal connection unavailable.");
      expect(host.querySelector("[data-mcp-editor]")).not.toBeNull();
    },
  );

  it.each(["/api/team/connection-scopes", "/api/team/my-connections/mcp/mail/key"])(
    "keeps Only for me disabled and never saves the shared key when %s fails", async (failedPath) => {
      const previous = fixture.api.getMockImplementation()!;
      fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
        if (init?.method === "PUT" && path === failedPath) throw new Error("Personal setup failed.");
        return previous(path, init);
      });
      await click("Add server");
      await type("textarea[aria-label='Server link or setup command']", 'claude mcp add --transport http mail https://mail.example.com/mcp -H "Authorization: Bearer $MAIL_KEY"');
      await type("input[aria-label='Authorization']", "mail-key-12345");
      await click("Add");

      expect(fixture.servers).toEqual([expect.objectContaining({ name: "mail", enabled: false })]);
      expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "" });
      expect(calls("POST", "/api/mcp/servers/mail/test")).toEqual([]);
      expect(calls("PATCH")).toEqual([]);
      expect(host.textContent).toContain("Personal setup failed.");
      expect(host.textContent).not.toContain("Connected:");
    },
  );

  it.each(["/api/team/connection-scopes", "/api/team/my-connections/mcp/mail/key"])(
    "never shares the personal key after %s fails, even if server updates fail and the row is later enabled", async (failedPath) => {
      const previous = fixture.api.getMockImplementation()!;
      fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
        if (init?.method === "PUT" && path === failedPath) throw new Error("Personal setup failed.");
        if (init?.method === "PUT" && path.startsWith("/api/mcp/servers/")) throw new Error("Server update failed.");
        return previous(path, init);
      });
      await click("Add server");
      await type("textarea[aria-label='Server link or setup command']", 'claude mcp add --transport http mail https://mail.example.com/mcp -H "Authorization: Bearer $MAIL_KEY"');
      await type("input[aria-label='Authorization']", "mail-key-12345");
      await click("Add");

      expect.soft(host.textContent).toContain("Personal setup failed.");
      expect.soft(fixture.servers).toEqual([expect.objectContaining({ name: "mail", enabled: false })]);
      expect.soft(calls("POST", "/api/mcp/servers/mail/test")).toEqual([]);
      expect.soft(calls("PATCH")).toEqual([]);
      await click("Cancel");
      await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
      await settle();
      await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Turn mail on"]')!.click());
      await settle();

      expect(fixture.servers).toEqual([expect.objectContaining({ name: "mail", enabled: true })]);
      expect(fixture.sharedHeaders.mail).toEqual({ Authorization: "" });
    },
  );
});

describe("A saved server's switch", () => {
  it("says it's off until it passes a test while that test runs", async () => {
    let answer: (result: Record<string, unknown>) => void = () => {};
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && path.endsWith("/test")
      ? new Promise((resolve) => { answer = resolve; }) : previous(path, init));
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.acme.example/mcp");
    await click("Add");
    expect(host.querySelector("[data-mcp-testing]")?.textContent?.trim()).toBe("Off until it passes a test: testing it now.");
    await act(async () => answer({ ok: true, tools: [{ name: "search" }] }));
    await settle();
    expect(host.querySelector("[data-mcp-testing]")).toBeNull();
    expect(host.textContent).toContain("Connected: 1 tool");
  });

  it("says the first start may be a download, then shows what the server printed as plain text", async () => {
    let answer: (result: Record<string, unknown>) => void = () => {};
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && path.endsWith("/test")
      ? new Promise((resolve) => { answer = resolve; }) : previous(path, init));
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "npx -y notes-mcpp");
    await click("Add");
    expect(host.querySelector("[data-mcp-testing]")?.textContent?.trim())
      .toBe("Off until it passes a test: testing it now. The first start downloads it, which can take up to two minutes.");
    await act(async () => answer({ ok: false, error: "The server stopped before the MCP handshake finished.", output: "npm error 404 <b>Not Found</b>\nhttps://registry.npmjs.org/notes-mcpp" }));
    await settle();
    expect(host.querySelector("[data-mcp-testing]")).toBeNull();
    expect(host.textContent).toContain("Saved, but off: the test failed. The server stopped before the MCP handshake finished.");
    const output = host.querySelector("[data-mcp-output]")!;
    expect(output.textContent).toBe("npm error 404 <b>Not Found</b>\nhttps://registry.npmjs.org/notes-mcpp");
    expect(output.children).toHaveLength(0);
    expect(calls("PATCH")).toEqual([]);
  });

  it("Test says the first start may be a download, asks on until the test ends, and leaves every other server usable", async () => {
    const answers: Array<(result: Record<string, unknown>) => void> = [];
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && path === "/api/mcp/servers/notes/test"
      ? new Promise((resolve) => { answers.push(resolve); }) : previous(path, init));
    fixture.servers = [
      { name: "notes", command: "npx", args: ["-y", "notes-mcp"], envKeys: [], enabled: false },
      { name: "mail", type: "http", url: "https://mail.example.com/mcp", headerKeys: [], enabled: false },
    ];
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='Refresh MCP servers']")!.click());
    await settle();
    const row = (name: string) => [...host.querySelectorAll("[data-mcp-row]")].find((element) => element.textContent?.startsWith(name))!;
    const controls = (name: string) => [...row(name).querySelectorAll<HTMLButtonElement>("[data-mcp-row-actions] button")];
    await act(async () => controls("notes").find((element) => element.textContent?.trim() === "Test")!.click());
    await settle();
    const waiting = () => host.querySelector("[data-mcp-testing]")?.textContent?.trim();
    expect(waiting()).toBe("The first start downloads it, which can take up to two minutes.");
    expect(controls("notes").every((element) => element.disabled)).toBe(true);
    expect(controls("mail").some((element) => element.disabled)).toBe(false);
    expect(button("Add server")!.disabled).toBe(false);
    await act(async () => row("mail").querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await settle();
    expect(calls("PATCH")).toEqual([{ url: "/api/mcp/servers/mail", body: { enabled: true } }]);

    await act(async () => answers[0]!({ ok: false, reason: "starting", error: "It is still starting." }));
    await settle();
    expect(answers).toHaveLength(2);
    expect(waiting()).toBe("The first start downloads it, which can take up to two minutes.");
    expect(host.textContent).not.toContain("It is still starting.");
    await act(async () => answers[1]!({ ok: true, tools: [{ name: "read_notes" }] }));
    await settle();
    expect(waiting()).toBeUndefined();
    expect(host.textContent).toContain("Connected: 1 tool");
    expect(controls("notes").some((element) => element.disabled)).toBe(false);
    expect(calls("PATCH", "/api/mcp/servers/notes"), "Test alone switches nothing on").toEqual([]);
  });

  it("keeps a server a passing test just switched on, on, when a click lands right after", async () => {
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000_000);
      await click("Add server");
      await type("textarea[aria-label='Server link or setup command']", "https://mcp.acme.example/mcp");
      await click("Add");
      expect(calls("PATCH", "/api/mcp/servers/acme")).toEqual([{ url: "/api/mcp/servers/acme", body: { enabled: true } }]);
      // The person reached for the Off they saw: the click lands a moment after the test switched it on.
      now.mockReturnValue(1_000_900);
      await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Turn acme off"]')!.click());
      await settle();
      expect(calls("PATCH", "/api/mcp/servers/acme"), "never switched straight back off").toHaveLength(1);
      expect(host.querySelector('[role="switch"][aria-label="Turn acme off"]')?.getAttribute("aria-checked")).toBe("true");
      expect(host.textContent).toContain("acme is on: it passed its test a moment ago.");
      // Later, the same click switches it off.
      now.mockReturnValue(1_000_000 + SWITCH_SETTLE_MS + 1);
      await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Turn acme off"]')!.click());
      await settle();
      expect(calls("PATCH", "/api/mcp/servers/acme").at(-1)).toEqual({ url: "/api/mcp/servers/acme", body: { enabled: false } });
      expect(host.querySelector('[role="switch"][aria-label="Turn acme on"]')?.getAttribute("aria-checked")).toBe("false");
    } finally {
      now.mockRestore();
    }
  });

  it("goes to the unfinished choice of bots on a server that was saved before saving its bots failed, without testing or switching it on", async () => {
    fixture.bots = [{ id: "ps", name: "Personal Shopper" }];
    const base = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST" && path === "/api/mcp/servers") {
        fixture.servers = [...fixture.servers, { name: "vinted", type: "http", url: "https://mcp.vinted.example/mcp", headerKeys: [], enabled: false, optIn: true, accessPending: true,
          botAccess: { state: { kind: "none", bots: 1 }, newBots: false, templateDecides: false, pending: true } }];
        throw Object.assign(new Error("Nothing was saved (disk full)."), { body: { added: true, name: "vinted", code: "not_saved", view: { enabled: false, pending: true } } });
      }
      if ((init?.method ?? "GET") === "GET" && path === "/api/mcp/servers/vinted/bots") {
        return { enabled: false, optIn: true, pending: true, newBots: false, templateDecides: false, state: { kind: "none", bots: 1 }, fingerprint: "f1",
          bots: [{ id: "ps", name: "Personal Shopper", hidden: false, busy: false, inherits: true, selected: false, status: "not-selected", editable: true }] };
      }
      return base(path, init);
    });
    await click("Add server");
    await type("textarea[aria-label='Server link or setup command']", "https://mcp.vinted.example/mcp");
    await act(async () => ([...host.querySelectorAll("[data-mcp-add-access] label")].find((element) => element.textContent?.startsWith("Selected bots"))!.querySelector("input") as HTMLInputElement).click());
    await settle();
    await act(async () => host.querySelector<HTMLInputElement>('[data-mcp-bot-row="ps"] input')!.click());
    await click("Add");
    expect(host.querySelector("[data-mcp-editor]"), "the editor closes: the server exists").toBeNull();
    expect(host.textContent).toContain("vinted was added and is off, but choosing its bots did not finish");
    expect(host.querySelector('[data-mcp-access="vinted"] [data-mcp-access-sheet]'), "its Bots section is open to finish").not.toBeNull();
    expect(calls("POST", "/api/mcp/servers/vinted/test"), "never tested").toEqual([]);
    expect(calls("PATCH", "/api/mcp/servers/vinted"), "never switched on").toEqual([]);
    expect(host.querySelector('[role="switch"][aria-label="Turn vinted on"]')!.hasAttribute("disabled")).toBe(true);
    expect(host.querySelector("[data-mcp-access-pending]")).not.toBeNull();
  });
});
