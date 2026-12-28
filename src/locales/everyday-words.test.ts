import { describe, expect, it } from "vitest";

import en from "./en.json";

const english = en as Record<string, string>;

const EVERYDAY_PREFIXES: Record<string, readonly string[]> = {
  "the chat and the composer": [
    "chat.", "composer.", "attach.", "toolStep.", "approval.", "question.", "signIn.", "limits.", "call.", "task.", "room.",
  ],
  "notifications and alerts": ["attention.", "notifications.", "error.", "readyBots.", "app.loading."],
  "the sidebar and the switcher": ["sidebar."],
  "moving from Grok Bot": ["grokMove."],
  "the rail of Clouds and its ＋": ["rail.", "railUsage."],
  "a place's color, in Settings": ["placeLook."],
  "the bot panel": [
    "botPanel.", "botApi.", "botSettings.simple.", "botAccess.tools.", "botAccess.browser.", "memory.learnFromRooms.", "memory.upkeep.",
  ],
  "the Screen panel and where a bot works": [
    "place.", "computer.tab.", "computer.simple.", "computer.phase.", "computer.cloud.", "computer.badge.", "computer.problem.",
    "computer.screen.", "vm.cloud.", "browser.",
  ],
  "MausBot Cloud: buying it, setting it up, moving to it and sharing with it": [
    "cloudBuy.", "cloudIntro.", "cloudTrial.", "cloudCancel.", "cloudSetup.", "cloudIntent.", "cloudNotice.", "cloudHowTo.", "whatsNew.",
    "cloudCredit.", "cloudPower.", "cloudSignIn.", "cloudAdd.", "cloudHome.", "cloudPhone.", "cloudAccount.", "pro.", "lending.",
    "files.", "usageMeter.", "roomCard.", "botLimit.",
  ],
  "routines and automations": ["routines.", "automations."],
  "the team map": ["canvas.", "mapComputer.", "canvasComputers."],
  "Apps": ["apps.", "connectors.", "githubSignIn."],
  "signing in to Claude": ["claudeSignIn."],
  "updating an AI's own app": ["engineSetup.cliUpdate."],
  "the Settings pages Simple mode shows": ["settings.section.", "settings.group.", "settings.mcpCalls.", "settings.logins."],
  "Settings's pages, its search and Devices": [
    "settings.page.", "settings.scope.", "settings.place.", "settings.glance.", "settings.overview.", "settings.search.", "phone.pair.", "phone.reach.",
    "devicesPage.",
  ],
  "the Usage page and its traces": ["trace.", "usage.page."],
};

const EVERYDAY_KEYS: Record<string, readonly string[]> = {
  "the Screen panel": [
    "computer.close", "computer.sleepTitle", "computer.capturingVm", "computer.capturingLocal", "computer.chooseCloudWake",
    "computer.chooseCloudOpen", "computer.chooseCloudManage", "computer.autoChooseCloudOpen", "computer.createVm", "computer.replaceVm",
    "computer.openVmSetup", "computer.confirm.replaceVm", "computer.err.emptyFrame", "computer.err.frameTimeout", "computer.err.noDesktopLink",
    "computer.err.vmNotReady", "computer.err.vmEngine", "computer.err.localEngine", "computer.err.vmOpenSettings", "computer.worksOnHint",
    "computer.worksOnHintCloudHome", "computer.linux.waylandAfter", "vm.dest.vm", "vm.setup.start", "vm.setup.starting", "vm.stopped.detail",
    "vm.stopped.idle",
  ],
  "the bot panel": [
    "botOverview.line.computer", "botOverview.line.privateWorkspace", "botOverview.preference.cloud", "botOverview.preference.vm",
    "botSettings.replyStyle.conversationalHint", "voice.engine",
  ],
  "adding and sharing a bot": ["newBot.presetKeeps", "template.neverShared", "template.arrives"],
  "signing in to an AI, the Cloud's own sign-in included": [
    "engineSetup.claude.connectedAccount", "engineSetup.device.description", "engineSetup.device.security",
    "engineSetup.device.connectedAccount", "engineSetup.device.failed", "engineSetup.device.enableNote", "engineSetup.device.interrupted", "accounts.claude.emailCode",
    "engineSetup.grokBuild.description",
    "engineSetup.grokBuild.security", "engineSetup.grokBuild.connectedAccount", "engineSetup.grokBuild.failed",
    "engineSetup.serverInstall", "engineSetup.serverUpdate", "engineSetup.serverInstalling", "engineSetup.sendRedirect",
    "engineSetup.sameMachine", "engineSetup.invalidStatus", "engines.trialCredit", "engines.trialCreditEnded",
    "keys.cerebras.desc", "keys.groq.desc", "keys.meta.desc",
  ],
  "the Settings pages Simple mode shows": [
    "settings.diagnostics.subtitle", "settings.diagnostics.elsewhere", "settings.import.appsSubtitle", "settings.profiles.temporaryHint",
    "settings.profiles.myChromeUnavailable", "remote.serverPairing.error",
  ],
};

type Word = { word: string; pattern: RegExp; say: string };

const INTERNAL_WORDS: readonly Word[] = [
  { word: "engine", pattern: /\bengines?\b/i, say: "AI" },
  { word: "instance", pattern: /\binstances?\b/i, say: "AI account" },
  // "Your own server" is the person's own word for a computer they run OpenMausBot on (the rail's ＋).
  { word: "server", pattern: /(?<!(?:Discord|Slack|MCP|own) )\bservers?\b/i, say: "the app, the Cloud when it is hosted, or your own server" },
  { word: "Composio", pattern: /composio/i, say: "connected apps" },
  { word: "Cloud computer", pattern: /\bcloud computers?\b/i, say: "cloud desktop" },
  { word: "VPS", pattern: /\bVPS\b/, say: "your own machine" },
  { word: "Local VM", pattern: /\bLocal VMs?\b/i, say: "private desktop" },
  { word: "workspace", pattern: /\bworkspaces?\b/i, say: "installation, or leave it out" },
];

const PENDING_WORDS: readonly Word[] = [
  { word: "This computer", pattern: /\bThis computer\b/, say: "this Mac or this PC" },
  { word: "My Cloud", pattern: /\bMy Cloud\b/, say: "the Cloud" },
  { word: "lent", pattern: /\b(?:lent|lends?|lending)\b/i, say: "shared, or let … use" },
];

const ALLOWED: Record<string, string> = {
  "grokMove.connect.where": "names the Server URL field of Grok Bot's own form, where the link is pasted",
  "grokMove.connector.where": "names the Server URL field of Grok Bot's own form, where the link is pasted",
  "sidebar.servers": "the switcher's own Servers list, renamed with the one-workspace switcher",
  "sidebar.switchServer": "the switcher's own Servers list, renamed with the one-workspace switcher",
  "sidebar.switchServerError": "points at the app menu's Server menu",
  "sidebar.update.howOther": "a server added from the app menu's Server menu: its update is for whoever runs it, not this app",
  "sidebar.update.howOtherRestart": "a server added from the app menu's Server menu: its update is for whoever runs it, not this app",
  "botAccess.tools.syntax": "the tool names people type, such as mcp:SERVER:NAME",
  "chat.notice.modelServerStoppedAnswering": "the person's model server at a named host, not the app's internal server",
  "rail.local": "the owner's own name for the ＋ choice that adds a workspace of this computer's own",
  "rail.localNumbered": "a new workspace's first name, which the person may change, in the owner's word for it",
  "connectors.composioDashboard.title": "shown only with the person's own Composio key: their account on composio.dev, by its name",
  "connectors.composioDashboard.hint": "shown only with the person's own Composio key: their account on composio.dev, by its name",
  "connectors.composioPersonal.using": "shown only with the person's own personal Composio key: Composio For You is that service's own name",
  "connectors.disconnectForYou": "shown only with the person's own personal Composio key: names composio.dev, where the same app goes",
  "devicesPage.map.servers": "the device map's narrow column header, which the owner asked to keep short; the list under it says your own servers",
};

const prefixes = Object.values(EVERYDAY_PREFIXES).flat();
const keys = Object.values(EVERYDAY_KEYS).flat();
const everyday = (key: string) => keys.includes(key) || prefixes.some((prefix) => key.startsWith(prefix));
const prose = (text: string) => text.replace(/\{\w+\}/g, "").replace(/`[^`]*`/g, "");
const wordsIn = (text: string, words: readonly Word[] = INTERNAL_WORDS) =>
  words.filter(({ pattern }) => pattern.test(prose(text))).map(({ word, say }) => `"${word}" (say ${say})`);

describe("everyday screens", () => {
  it("say what a person knows instead of the app's internal words", () => {
    const offending = Object.entries(english)
      .filter(([key]) => everyday(key) && !Object.hasOwn(ALLOWED, key))
      .flatMap(([key, text]) => wordsIn(text).map((what) => `${key}: ${what}`));
    expect(offending).toEqual([]);
  });

  it("list only keys and prefixes that exist, and allow only everyday keys that still need it", () => {
    const all = Object.keys(english);
    expect(keys.filter((key) => !Object.hasOwn(english, key))).toEqual([]);
    expect(prefixes.filter((prefix) => !all.some((key) => key.startsWith(prefix)))).toEqual([]);
    const stale = Object.keys(ALLOWED).filter((key) => !Object.hasOwn(english, key) || !everyday(key) || wordsIn(english[key]!).length === 0);
    expect(stale).toEqual([]);
  });

  it("catch each internal word, and let placeholders, commands, MCP servers and Discord or Slack servers through", () => {
    for (const bad of [
      "Switch to another engine", "Add an instance", "Restart the server", "Connect apps through Composio",
      "Start the cloud computer", "Self-hosted VPS", "Create Local VM", "Choose a workspace",
    ]) expect(wordsIn(bad), bad).not.toEqual([]);
    for (const good of [
      "Switch this bot to another AI", "Pick a Discord server", "Post in your Slack servers", "Copy to {server}", "Add your own server",
      "Run `openmausbot server start`", "Open the Cloud", "Start the cloud desktop", "Your MCP servers", "Add MCP server", "Private desktop",
    ]) expect(wordsIn(good), good).toEqual([]);
  });

  for (const { word, pattern, say } of PENDING_WORDS) {
    const left = Object.entries(english).filter(([key, text]) => everyday(key) && pattern.test(prose(text))).length;
    it.todo(`"${word}" (say ${say}), still in ${left} everyday keys, once the screens that name it are rebuilt`);
  }
});
