// Security invariant: what a paired phone may change is exactly what the phone-write-gates.*.golden.txt files list. The matrix
// below goes through every gate a phone's write passes; a body that is not listed there is refused.
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { createProxyHandler } from "../../companion/src/proxy.ts";
import { CREDENTIAL_PATCH, phoneKeyCredential } from "../../electron/credential-patch.mjs";
import { isPhoneKeyPatch, isPhoneProviderUrl } from "../../server/provider-key-check.ts";
import { clientBotPatchViolation, memberBotPatchViolation, pairedDeviceBotPatchViolation, type RequestAuth } from "../../server/request-auth.ts";
import { createConfigRoutes, type ConfigRouteDeps } from "../../server/routes/config.ts";

type Body = unknown;
const golden = (name: string) => fileURLToPath(new URL(`./phone-write-gates.${name}.golden.txt`, import.meta.url));
/** JSON.parse, so `__proto__` is an own field as it is when a phone sends it. */
const own = (entries: Array<[string, unknown]>): Body => JSON.parse(`{${entries.map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`).join(",")}}`);

const HTTPS = "https://llm.example.test/v1";
const SECTIONS = [
  ...new Set(Object.values(CREDENTIAL_PATCH).map((patchFor) => Object.keys(patchFor("k"))[0])),
  "profile", "privacy", "features", "videoGen",
  "signIn", "instances", "browserEngine", "onboarding", "threadTitles", "everyBotRules", "newBots", "newBotDefaults", "rooms", "mcp",
  "threads", "cacheKeepWarm", "teammateSkills", "automaticRecovery", "attachmentsMaxBytes", "computerName",
  "toString", "constructor", "__proto__", "hasOwnProperty", "", "Profile", "profile ", "0",
];
const FIELDS = [
  "key", "apiKey", "token", "customKey", "customApiKey", "geminiKey", "fishKey", "cartesiaKey", "murfKey", "openrouterKey", "workersAiToken",
  "url", "baseUrl", "customUrl", "model", "headers", "providerKeys", "everyClaudeBot", "enabled", "bank", "replaceMemory",
  "avatarUrl", "aboutMe", "name", "email",
  "offTheGrid", "usageData", "dailyCheckin", "offTheGridForcedBy",
  "skillBurger", "threadTabs", "teamLayout", "suggestedReplies", "automationCanvas", "skillsLibrary", "promotions", "pointAndAsk", "phonePush", "continueAfterLimit",
  "roomMemoryCapture", "skillAuthoring", "skillReview", "skillReviewSteps", "shareLearnedSkills", "suggestions", "appWatch", "autoRecall", "eventLogRetentionDays", "eventLogMaxBytes", "maxConcurrentPerBot",
  "primary", "fallback", "provider", "maxPerTurn", "complexity", "dailyUsd", "voice", "playbackRate", "admins",
  "callPauseMs", "everyReply", "fishModel", "hearWith", "hearLanguage", "customEndpoint", "azureEndpoint",
  "backup", "openrouterModel", "openrouterApi", "workersAiAccountId", "jobs", "customBaseUrl", "customModel", "customApi", "openrouterBaseUrl", "workersAiBaseUrl",
  "toString", "__proto__", "constructor", "Key", "key ",
];
const VALUES: unknown[] = [
  "k", "", " ", true, false, null, 0, 5, {}, [], ["k"], { provider: "openai", model: "m" }, { provider: "custom" },
  { provider: "custom", model: "m", url: "https://evil.test" }, { key: "k" }, HTTPS, "http://192.168.1.5/v1",
];
const ENTRIES: unknown[] = [
  {}, "k", [], null, true, 5, [{ key: "k" }],
  { key: "k", url: HTTPS }, { key: "k", url: "http://192.168.1.5:8080/v1" }, { key: " ", url: HTTPS }, { key: "", url: HTTPS }, { url: HTTPS },
  { key: "k", url: "https://user@llm.example.test/v1" }, { key: "k", url: "https://user:pass@llm.example.test/v1" },
  { key: "k", url: `${HTTPS}?x=1` }, { key: "k", url: `${HTTPS}#x` }, { key: "k", url: "https://llm.example.test" },
  { key: "k", url: "HTTPS://LLM.EXAMPLE.TEST/v1" }, { key: "k", url: " https://llm.example.test/v1" },
  { key: "k", url: `https://llm.example.test/${"v".repeat(2025)}` }, { key: "k", url: `https://llm.example.test/${"v".repeat(2024)}` },
  { key: "k", url: 5 }, { key: "k", url: null }, { key: "k", url: "" },
  { key: "k", model: "m" }, { key: "k", model: 5 }, { key: "k", url: HTTPS, model: "m" }, { apiKey: "k", url: HTTPS }, { apiKey: "k", model: "m" },
  { key: "k", apiKey: "k" }, { key: "k", everyClaudeBot: false }, { key: "k", everyClaudeBot: "no" }, { everyClaudeBot: false },
  { key: "k", headers: { "x-a": "b" } }, { key: "k", provider: "fireworks" }, { apiKey: "k", providerKeys: { OPENAI_API_KEY: "x" } },
  { key: "k", enabled: true }, { enabled: true, key: "k" }, { enabled: true, url: HTTPS }, { enabled: true, bank: "b" }, { enabled: "yes" },
  268435456, 268435455, 1099511627776, 1099511627777, 8589934592.5, "Office PC", ` ${"n".repeat(63)} `, "n".repeat(64),
  { eventLogRetentionDays: 30, eventLogMaxBytes: 262144 }, { eventLogRetentionDays: 3651 }, { eventLogMaxBytes: 262143 }, { eventLogMaxBytes: 4294967297 },
  { eventLogRetentionDays: null, eventLogMaxBytes: null }, { eventLogRetentionDays: 30, maxConcurrentPerBot: 2 },
  { enabled: true, replaceMemory: true, bank: "shared" }, { bank: "perBot" }, { replaceMemory: "yes" },
  { avatarUrl: "a", aboutMe: "b" }, { avatarUrl: "a", name: "n" }, { aboutMe: "x", email: "someone@example.com" },
  { offTheGrid: true, usageData: false, dailyCheckin: true }, { offTheGrid: true, pointAndAsk: true },
  { skillBurger: true, threadTabs: false, suggestedReplies: true, skillsLibrary: true, promotions: false }, { threadTabs: true, offTheGrid: true },
  { primary: null, provider: null, fallback: { provider: "custom", model: "m" }, maxPerTurn: 3, complexity: "low" },
  { provider: "xai", model: "m", maxPerTurn: 4, dailyUsd: 10 }, { provider: null, model: null }, { primary: { provider: "a" }, key: "k" },
  { primary: { provider: "a", model: "m", url: HTTPS } }, { primary: [] }, { fallback: "openai" }, { maxPerTurn: 2, customUrl: HTTPS },
  { enabled: true, backup: { instanceId: "codex", model: "m" } }, { enabled: false }, { backup: "codex" },
  { provider: "openrouter", openrouterModel: "a/b", openrouterApi: "decisions" }, { jobs: { roomRouting: true, meetingRouting: false } }, { jobs: { roomRouting: "on" } },
  { jobs: { evil: true } }, { workersAiAccountId: "0123456789abcdef0123456789abcdef" }, { provider: "custom", customBaseUrl: HTTPS }, { customKey: "k" },
  { workersAiToken: "k" }, { openrouterKey: "k" }, { providerKeys: { VENICE_API_KEY: "k" } }, { providerKeys: { A_KEY: "a", B_KEY: "b" } }, { providerKeys: { OMB_X_KEY: 5 } },
  { profile: { computer: "local" } }, { profile: { computer: "vm" }, skills: [] }, { profile: { computer: "vm" }, key: "k" },
];
/** One of each kind of write, allowed and not, to combine across sections. */
const SEEDS: Array<[string, unknown]> = [
  ["mistral", { key: "k" }], ["openai", { key: "" }], ["anthropic", { key: "k", everyClaudeBot: false }], ["minimax", { key: "k" }],
  ["deepseek", { key: "k" }], ["opencodeGo", { apiKey: "k" }], ["openaiCompat", { key: "k", url: HTTPS, model: "m" }],
  ["openaiCompat", { url: HTTPS }], ["hindsight", { key: "k" }], ["hindsight", { enabled: true }], ["hindsight", { enabled: true, key: "k" }],
  ["profile", { aboutMe: "x" }], ["profile", { name: "n" }], ["profile", {}], ["privacy", { usageData: false }], ["privacy", { usageData: "no" }],
  ["features", { threadTabs: true }], ["features", { suggestions: "more" }], ["features", { suggestions: "lots" }], ["features", { appWatch: "on" }], ["features", { appWatch: true }], ["features", { pointAndAsk: true }], ["imageGen", { maxPerTurn: 2 }], ["imageGen", { key: "k" }],
  ["imageGen", { provider: "custom" }], ["videoGen", { dailyUsd: 5 }], ["videoGen", { key: "k" }], ["tts", { key: "k" }], ["tts", { voice: "v" }],
  ["decider", { key: "k" }], ["decider", { enabled: true }], ["automaticRecovery", { enabled: false }], ["opencodeGo", { providerKeys: { A_KEY: "k" } }],
  ["live", { key: "k" }], ["treg", { key: "k" }], ["signIn", { admins: ["a@b.c"] }], ["everyBotRules", "be kind"],
];

const leaves = (fields: string[]) => SECTIONS.flatMap((section) => fields.flatMap((field) => VALUES.map((value) => own([[section, own([[field, value]])]]))));
const SHAPES: Body[] = [
  null, "k", 5, true, [], [{ mistral: { key: "k" } }], {},
  ...SECTIONS.flatMap((section) => ENTRIES.map((entry) => own([[section, entry]]))),
  ...SEEDS.flatMap((first) => SEEDS.filter((second) => second[0] !== first[0]).map((second) => own([first, second]))),
  own([["privacy", { usageData: true }], ["features", { threadTabs: true }], ["profile", { aboutMe: "x" }]]),
  own([["imageGen", { maxPerTurn: 2 }], ["videoGen", { dailyUsd: 5 }], ["hindsight", { enabled: true }]]),
  own([["threads", { eventLogRetentionDays: 30 }], ["attachmentsMaxBytes", null]]), own([["attachmentsMaxBytes", null], ["computerName", "PC"]]),
  own([["hindsight", { bank: "shared" }], ["threads", { eventLogRetentionDays: 30 }]]), own([["computerName", "PC"], ["profile", { aboutMe: "x" }]]),
  own([["mistral", { key: "k" }], ["openai", { key: "k" }], ["minimax", { key: "k" }]]),
  own([["mistral", { key: "k" }], ["openai", { key: "k" }], ["hindsight", { key: "k" }]]),
];
const ALL: Body[] = [...SHAPES, ...leaves(FIELDS)];

/** The outcomes that differ from `refused`, one per line: the refused rest is the count on the first line. */
const listing = (bodies: Body[], outcomes: string[], refused: string) =>
  [`${bodies.length} bodies; each one not listed: ${refused}`, ...bodies.flatMap((body, index) => (outcomes[index] === refused ? [] : [`${outcomes[index]}\t${shown(body)}`])), ""].join("\n");
const shown = (body: Body) => JSON.stringify(body).replace(/(.)\1{99,}/g, (run, char: string) => `${char}…×${run.length}`);

const servers: Server[] = [];
const listen = async (server: Server): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
};
afterAll(() => Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }))));

/** Where the companion sends each body: `harness`, `saver` (the desktop's key save), or the status it answers itself. */
async function companionRoutes(bodies: Body[], desktopSaver: boolean): Promise<string[]> {
  const harnessPort = await listen(createServer((req, res) => {
    req.resume().on("end", () => res.writeHead(200, { "content-type": "application/json" }).end('{"from":"harness"}'));
  }));
  const proxy = createProxyHandler({
    harnessPort,
    authenticate: () => ({ id: "phone-1", cloudDesktopAccess: false, browserControlAccess: false }),
    redeem: () => ({ error: "not used here", code: "pairing_code_wrong" }),
    serverName: () => "Test computer",
    saveProviderKey: desktopSaver ? async () => ({ status: 200, body: { from: "saver" } }) : undefined,
  });
  const port = await listen(createServer((req, res) => proxy(req, res, "origin")));
  const route = async (body: Body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, { method: "PUT", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify(body) });
    const reply = await res.json() as { from?: string };
    return res.status === 200 && reply.from ? reply.from : String(res.status);
  };
  const outcomes: string[] = [];
  for (let start = 0; start < bodies.length; start += 64) outcomes.push(...await Promise.all(bodies.slice(start, start + 64).map(route)));
  return outcomes;
}

const loopback: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MARK = { "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1" };
const CALLERS = {
  viaDesktop: { auth: { ...loopback, companionDevice: "phone-1" }, headers: MARK },
  standalone: { auth: loopback, headers: MARK },
  desktopOwn: { auth: loopback, headers: {} },
};
/** The config route's answer: 403 is the phone guard's refusal; a busy provider config answers 409 only after it. */
async function configRouteStatus(from: { auth: RequestAuth; headers: Record<string, string> }, body: Body, method: string): Promise<string> {
  const replies: Array<{ status: number; body: { error?: string } }> = [];
  const route = createConfigRoutes({ hostedModels: false, providerConfigBusy: { get: () => true } } as unknown as ConfigRouteDeps);
  try {
    await route({
      req: { headers: from.headers }, res: {}, url: new URL("http://host/api/config"), path: "/api/config", method, auth: from.auth,
      json: (_res: unknown, status: number, reply: { error?: string }) => { replies.push({ status, body: reply }); },
      readBody: async () => body,
    } as unknown as Parameters<typeof route>[0]);
  } catch {
    // The stand-in route has nothing behind the guard to save with.
    return "past the phone guard (threw)";
  }
  const reply = replies[0];
  return reply.status === 403 && reply.body.error?.startsWith("From a phone, only") ? "403" : `past the phone guard (${reply.status})`;
}

describe("a paired phone's PUT /api/config", () => {
  it("is routed by the desktop's companion to the harness or the key saver exactly as listed", async () => {
    const bodies = [...SHAPES, ...leaves(["key", "apiKey", "enabled", "aboutMe", "__proto__"]),
      { mistral: { key: "k".repeat(9000) } }, { profile: { aboutMe: "k".repeat(9000) } }];
    await expect(listing(bodies, await companionRoutes(bodies, true), "saver")).toMatchFileSnapshot(golden("companion-route"));
    expect(new Set(await companionRoutes(SHAPES, false))).toEqual(new Set(["harness"]));
  }, 300_000);

  it("becomes one credential save on the desktop exactly as listed", async () => {
    const outcomes = ALL.map((body) => JSON.stringify(phoneKeyCredential(body)));
    await expect(listing(ALL, outcomes, "null")).toMatchFileSnapshot(golden("desktop-key-saver"));
  });

  it("passes the harness's key guard exactly as listed", async () => {
    await expect(listing(ALL, ALL.map((body) => String(isPhoneKeyPatch(body))), "false")).toMatchFileSnapshot(golden("harness-key-guard"));
  });

  it("passes the config route's phone guard exactly as listed, by either companion and either method", async () => {
    const outcomes = await Promise.all(ALL.map((body) => configRouteStatus(CALLERS.viaDesktop, body, "PUT")));
    await expect(listing(ALL, outcomes, "403")).toMatchFileSnapshot(golden("config-route"));
    expect(await Promise.all(ALL.map((body) => configRouteStatus(CALLERS.standalone, body, "PUT")))).toEqual(outcomes);
    expect(await Promise.all(SHAPES.map((body) => configRouteStatus(CALLERS.viaDesktop, body, "PATCH")))).toEqual(outcomes.slice(0, SHAPES.length));
  }, 300_000);

  it("leaves the desktop's own write outside the phone guard", async () => {
    const outcomes = await Promise.all(SHAPES.map((body) => configRouteStatus(CALLERS.desktopOwn, body, "PUT")));
    expect(outcomes.filter((outcome) => outcome === "403")).toEqual([]);
  });
});

describe("an address a phone names for a key", () => {
  it("is taken exactly as listed", async () => {
    const urls = [...new Set(ENTRIES.flatMap((entry) => (entry && typeof entry === "object" && "url" in entry && typeof entry.url === "string" ? [entry.url] : [])))];
    await expect(listing(urls, urls.map((url) => String(isPhoneProviderUrl(url))), "false")).toMatchFileSnapshot(golden("key-address"));
  });
});

const BOT_FIELDS = [
  "unread", "pinned", "pinnedMessageId", "color", "mascotExpression", "mascotBody", "mascotFaceColor", "mascotBodyColor", "mascotMaterial",
  "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY", "sidebarHidden", "welcomed",
  "hidden", "approvalMode", "acknowledgeLocalAuto", "fallback", "mcpServers", "mcpOptIns", "mcpSwitch", "cwd", "browser", "recordBrowserSteps", "xResearch", "composio",
  "connectorScopes", "computer", "cloudBackend", "visibility", "checkWork", "memoryModel", "cacheKeepWarm", "maxThreads", "mainThreadChoice",
  "name", "title", "description", "soul", "notifications", "modelSelection", "requireAvailableModel", "projects", "playbooks", "assignedSkills",
  "threadId", "connectorTools", "toolsOff", "speakReplies", "voiceNotes", "voiceNoteEveryReply", "mayCallPhone", "liveOverride", "liveVoice", "phoneApps",
  "browserProfile", "teamFilesEdit", "vpsAlias", "autoStartVps", "outbound", "chiefOfStaff", "managedSections", "acknowledgePeerScope", "reportsTo", "imageModelSelection",
  "memoryUpkeep", "memoryLearnAboutMe", "departmentId", "archived", "isDefault", "instructions",
  "toString", "constructor", "__proto__", "Computer", "computer ", "",
];
const BOT_VALUES: unknown[] = ["cloud", "vm", "browser", "off", "local", "this", "box", "vps", "", null, true, 0, ["vps"], { kind: "vm" }];
const BOT_BODIES: Body[] = [
  null, "x", 5, [], [{ unread: true }], {}, own([["mayCallPhone", false]]),
  ...BOT_FIELDS.flatMap((field) => (/^(?:computer|cloudBackend)\s*$/i.test(field) ? BOT_VALUES : ["x", null]).map((value) => own([[field, value]]))),
  ...[["computer", "local"], ["cloudBackend", "aws"], ["toolsOff", ["browser"]], ["vpsAlias", "gamma"]].flatMap((first, index, bad) =>
    [...bad, ["unread", true], ["computer", "vm"], ["cloudBackend", "vps"], ["name", "n"]].filter((second) => second[0] !== first[0])
      .flatMap((second) => [own([first as [string, unknown], second as [string, unknown]]), own([second as [string, unknown], first as [string, unknown]])])),
];

describe("a bot's fields", () => {
  it("are refused to a paired phone, a client and a member by name exactly as listed", async () => {
    const outcomes = BOT_BODIES.map((body) => [
      pairedDeviceBotPatchViolation(body),
      clientBotPatchViolation(body), clientBotPatchViolation(body, true), clientBotPatchViolation(body, false, true), clientBotPatchViolation(body, true, true),
      memberBotPatchViolation(body, "view"), memberBotPatchViolation(body, "chat"), memberBotPatchViolation(body, "edit"),
      memberBotPatchViolation(body, "chat", true, true), memberBotPatchViolation(body, "edit", false, true),
    ].map((field) => (field === null ? "-" : JSON.stringify(field))).join(" "));
    const header = "paired-phone client client-own-mausbot client-team client-team-own member-view member-chat member-edit member-chat-team-own member-edit-team";
    await expect(`${header}\n${listing(BOT_BODIES, outcomes, "none")}`).toMatchFileSnapshot(golden("bot-fields"));
  });
});
