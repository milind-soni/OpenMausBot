// A real Team Cloud with the Owner, an Admin (Ben) and a Member (Bob), whose engine keeps its own files in its HOME the
// way Claude Code does (the synthetic CLI's FAKE_CLAUDE_HOME_FILES): each audience's engine runs in its own engine home,
// on each person's own Claude subscription sign-in there, so a shell in one person's chat never finds another's
// transcripts and no chat runs on another person's subscription. No bot box runs
// here (it needs Linux bubblewrap: server/engine-homes/box.linux.test.ts proves the box side).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { audienceHome } from "./engine-homes/layout.ts";
import { claudeProjectSlug } from "./engine-homes/migrate.ts";
import { personKey } from "./person-key.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { filesHolding } from "./testing/file-scan.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const posix = process.platform !== "win32";
const TOKEN = `ops_fake-team-homes-${randomBytes(8).toString("hex")}`;
const OWNER = { email: "olive@acme.test", role: "owner" as const };
const ADMIN = { email: "ben@acme.test", role: "admin" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };
const HOME_FILES = `import { readFileSync as readToolCalls } from "node:fs";
process.env.FAKE_CLAUDE_DUMP = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/dump.json";
process.env.FAKE_CLAUDE_SHELL_LOG = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/shell.jsonl";
process.env.FAKE_CLAUDE_HOME_FILES = "1";
process.env.FAKE_CLAUDE_RUN_BASH = "1";
process.env.FAKE_CLAUDE_EXIT_AFTER_TURN = "1";
process.env.FAKE_CLAUDE_LIMITED_FILE = process.env.HOME + "/limited.json";
try { process.env.FAKE_CLAUDE_TOOL_CALLS = readToolCalls(process.env.FAKE_CLAUDE_FIXTURE_DIR + "/tool-calls.json", "utf8"); } catch {}`;

let fx: CloudSendFixture, team: CloudTeamFixture;
let owner = "", admin = "", bob = "";
let bot: { id: string; mainThreadId: string };
let dataDir = "", bobHome = "", ownerHome = "", bobThread = "", bobSession = "", ownerThread = "";

const credentials = (home: string, token: string, expiresAt = Date.now() + 86_400_000) => {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "r", expiresAt } }));
  const before = new Date(Date.now() - 60_000);
  utimesSync(join(home, ".claude", ".credentials.json"), before, before);
};
const tokenIn = (home: string) => JSON.parse(readFileSync(join(home, ".claude", ".credentials.json"), "utf8")).claudeAiOauth.accessToken as string;
type Dump = { env: Record<string, string>; argv: string[]; cwd: string; signedInAs?: string | null };
const dumpOf = (home: string) => JSON.parse(readFileSync(join(home, "dump.json"), "utf8")) as Dump;
const scriptToolCalls = (calls: unknown[] | null) => {
  const file = join(team.home, "tool-calls.json");
  if (calls) writeFileSync(file, JSON.stringify(calls)); else rmSync(file, { force: true });
};
const shellLog = () => readFileSync(join(team.home, "shell.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { command: string; output: string });
const messages = async (token: string, threadId: string) => (await team.as(token, "GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as Array<{ role: string; kind?: string; text?: string }>;
const idle = async (token: string) => ((await team.as(token, "GET", "/api/bots")).body.bots as Array<{ activity?: string; busy?: boolean }>)
  .every((entry) => entry.activity !== "working" && !entry.busy);
async function turn(token: string, threadId: string, text: string, failure?: RegExp): Promise<Dump> {
  rmSync(join(team.home, "dump.json"), { force: true });
  const before = (await messages(token, threadId)).length;
  const sent = await team.as(token, "POST", `/api/bots/${bot.id}/messages`, { text, threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(async () => await idle(token) && (await messages(token, threadId)).length >= before + 2 && existsSync(join(team.home, "dump.json")),
    { timeout: 60_000, interval: 100 }).toBe(true);
  expect(failedTurns((await messages(token, threadId)).slice(before))).toEqual(failure ? [expect.stringMatching(failure)] : []);
  return dumpOf(team.home);
}
const newThread = async (token: string, title: string) => {
  const created = await team.as(token, "POST", `/api/bots/${bot.id}/tasks`, { title });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.task.threadId as string;
};
const transcriptsUnder = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }) as string[] : [])
  .filter((name) => name.endsWith(".jsonl")).map((name) => join(dir, name));

beforeAll(async () => {
  if (!posix) return;
  fx = await launchCloudSendFixture({ onePasswordToken: TOKEN, team: { id: "team-acme-homes", name: "Acme", engine: HOME_FILES, subscriptionClaude: true }, cloudEngine: HOME_FILES });
  team = fx.team!;
  dataDir = join(team.home, ".openmausbot");
  bobHome = audienceHome(dataDir, `member:${personKey({ id: "", email: BOB.email })}`);
  ownerHome = audienceHome(dataDir, `member:${personKey({ id: "", email: OWNER.email })}`);
  // A Team Cloud that ran before engine homes: a transcript no conversation names, in the server's HOME.
  mkdirSync(join(team.home, ".claude", "projects", "-srv-old"), { recursive: true });
  writeFileSync(join(team.home, ".claude", "projects", "-srv-old", "0a1b2c3d-9999-4222-8333-444455556666.jsonl"), "the lighthouse code\n");
  owner = (await team.pair(OWNER)).token!;
  admin = (await team.pair(ADMIN)).token!;
  bob = (await team.pair(BOB)).token!;
  // Each person's own Claude sign-in, where `claude auth login` in their own engine home writes it, once the account is theirs.
  const own = async () => ((await team.as(owner, "GET", "/api/instances")).body.instances as Array<{ instanceId: string; ownSignIn?: boolean }>)
    .find((entry) => entry.instanceId === "claude")?.ownSignIn === true;
  for (const until = Date.now() + 30_000; !(await own());) {
    if (Date.now() > until) throw new Error("the Team Cloud's Claude never became each person's own");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  credentials(bobHome, "tok-bob");
  credentials(ownerHome, "tok-olive");
  credentials(audienceHome(dataDir, `member:${personKey({ id: "", email: ADMIN.email })}`), "tok-ben");
  const created = await team.as(owner, "POST", "/api/bots", { name: "Scout", visibility: "everyone" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  bot = created.body.bot;
}, hostTimeout(120_000));

afterAll(async () => {
  await fx?.close();
});

it.runIf(posix)("each person's private chat runs in their own engine home on their own sign-in, and the team's chat on nobody's", async () => {
  bobThread = await newThread(bob, "Bob and Scout");
  const seen = await turn(bob, bobThread, "My locker code is sardine.");
  bobSession = seen.argv[seen.argv.indexOf("--session-id") + 1]!;
  expect(bobSession).toMatch(/^[0-9a-f-]{36}$/);
  expect(seen.env.HOME).toBe(bobHome);
  expect(seen.signedInAs).toBe("tok-bob");
  const transcript = join(bobHome, ".claude", "projects", claudeProjectSlug(seen.cwd), `${bobSession}.jsonl`);
  expect(readFileSync(transcript, "utf8")).toContain("sardine");
  // Nothing of it in the server's HOME, which every turn's shell could once read.
  expect(filesHolding(join(team.home, ".claude", "projects"), "sardine", { include: (file) => file.endsWith(".jsonl") })).toEqual([]);
  // The first start moved what no conversation names out of the server's HOME, to the held folder.
  expect(existsSync(join(team.home, ".claude", "projects", "-srv-old"))).toBe(false);
  const held = readdirSync(join(dataDir, "engine-homes", ".held"));
  expect(readFileSync(join(dataDir, "engine-homes", ".held", held[0]!, ".claude", "projects", "-srv-old", "0a1b2c3d-9999-4222-8333-444455556666.jsonl"), "utf8")).toContain("lighthouse");

  ownerThread = await newThread(owner, "Olive and Scout");
  const ownerTurn = await turn(owner, ownerThread, "Hello.");
  expect(ownerTurn.env.HOME).toBe(ownerHome);
  expect(ownerTurn.signedInAs).toBe("tok-olive");
  const adminTurn = await turn(admin, await newThread(admin, "Ben and Scout"), "Hello.");
  expect(adminTurn.env.HOME).toBe(audienceHome(dataDir, `member:${personKey({ id: "", email: ADMIN.email })}`));
  expect(adminTurn.signedInAs).toBe("tok-ben");
  // The team's chat is nobody's own: it never runs on a person's subscription, and says what to do instead.
  rmSync(join(team.home, "dump.json"), { force: true });
  expect((await team.as(owner, "POST", `/api/bots/${bot.id}/messages`, { text: "Hello, team.", threadId: bot.mainThreadId })).status).toBe(202);
  await expect.poll(async () => JSON.stringify(await messages(owner, bot.mainThreadId)), { timeout: 60_000, interval: 100 }).toContain("chat.notice.engineOwnSignInShared");
  expect(existsSync(join(team.home, "dump.json"))).toBe(false);
  expect(existsSync(join(audienceHome(dataDir, "team"), ".claude", ".credentials.json"))).toBe(false);
}, hostTimeout(180_000));

it.runIf(posix)("a shell in the Owner's chat, or an Admin's, lists and reads none of Bob's transcripts", async () => {
  const look = `ls -aR "$HOME"; echo "MATCHES=$(grep -rl sardine "$HOME" "${team.home}/.claude" 2>/dev/null | wc -l | tr -d ' ')"`;
  scriptToolCalls([{ name: "Bash", input: { command: look } }]);
  try {
    await turn(owner, await newThread(owner, "Olive looks around"), "What is in your home folder?");
    await turn(admin, await newThread(admin, "Ben looks around"), "What is in your home folder?");
  } finally {
    scriptToolCalls(null);
  }
  const shells = shellLog().filter((entry) => entry.command === look);
  expect(shells).toHaveLength(2);
  for (const shell of shells) {
    expect(shell.output).toContain("MATCHES=0");
    expect(shell.output).not.toContain(bobSession);
    expect(shell.output).not.toContain(bobHome);
  }
}, hostTimeout(120_000));

it.runIf(posix)("Bob's conversation resumes from his own home", async () => {
  const resumed = await turn(bob, bobThread, "What was my locker code?");
  expect(resumed.argv).toContain("--resume");
  expect(resumed.argv[resumed.argv.indexOf("--resume") + 1]).toBe(bobSession);
  const answers = (await messages(bob, bobThread)).filter((message) => message.role === "bot" && message.kind !== "activity");
  expect(JSON.stringify(answers.at(-1))).not.toMatch(/No conversation found|Not logged in/);
  const transcript = join(bobHome, ".claude", "projects", claudeProjectSlug(resumed.cwd), `${bobSession}.jsonl`);
  expect(readFileSync(transcript, "utf8").trim().split("\n")).toHaveLength(2);
}, hostTimeout(90_000));

it.runIf(posix)("Bob's own subscription at its limit holds nobody else's Claude, and nobody else hears of it", async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
  writeFileSync(join(bobHome, "limited.json"), JSON.stringify({ status: "rejected", rateLimitType: "seven_day", resetsAt }));
  try {
    await turn(bob, bobThread, "One more thing.", /weekly limit is used up/);
    expect(JSON.stringify(await messages(bob, bobThread)), "Bob hears of his own limit").toMatch(/limit/i);
    const holds = join(dataDir, "limit-holds.json");
    expect(existsSync(holds) ? readFileSync(holds, "utf8") : "", "no hold on the team's Claude").not.toContain("claude");
    expect(JSON.stringify((await team.as(owner, "GET", "/api/limit-resets")).body)).not.toMatch(new RegExp(String(resetsAt)));
    // Olive's next turn runs on her own subscription, and her conversation says nothing of Bob's limit.
    const before = (await messages(owner, ownerThread)).length;
    const hers = await turn(owner, ownerThread, "Are you free?");
    expect(hers.signedInAs).toBe("tok-olive");
    const said = JSON.stringify((await messages(owner, ownerThread)).slice(before));
    expect(said).not.toMatch(/limit|resets/i);
  } finally {
    rmSync(join(bobHome, "limited.json"), { force: true });
  }
}, hostTimeout(120_000));

it.runIf(posix)("a sign-in refreshed in Bob's chat stays his own: it never becomes the team's or reaches another chat", async () => {
  credentials(bobHome, "tok-bob", Date.now() - 1_000);
  expect((await turn(bob, bobThread, "Still there?")).signedInAs).toBe("tok-bob+");
  expect(tokenIn(bobHome)).toBe("tok-bob+");
  // Once his engine's write has settled, another spawn still takes nothing of it.
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect((await turn(owner, ownerThread, "And you?")).signedInAs).toBe("tok-olive");
  expect(tokenIn(ownerHome)).toBe("tok-olive");
  expect(existsSync(join(team.home, ".claude", ".credentials.json"))).toBe(false);
}, hostTimeout(90_000));

it.runIf(posix)("a Team Cloud that kept transcripts in its HOME moves each one to its conversation's home on its next start", async () => {
  const slugDir = join(bobHome, ".claude", "projects");
  const project = readdirSync(slugDir)[0]!;
  const legacy = join(team.home, ".claude", "projects", project, `${bobSession}.jsonl`);
  mkdirSync(dirname(legacy), { recursive: true });
  renameSync(join(slugDir, project, `${bobSession}.jsonl`), legacy);
  rmSync(join(dataDir, "engine-homes", ".migrated"));
  await team.relaunch();
  const resumed = await turn(bob, bobThread, "Are you back?");
  expect(resumed.argv[resumed.argv.indexOf("--resume") + 1]).toBe(bobSession);
  expect(existsSync(legacy)).toBe(false);
  expect(readFileSync(join(slugDir, project, `${bobSession}.jsonl`), "utf8")).toContain("sardine");
}, hostTimeout(120_000));

it.runIf(posix)("a member who leaves takes their engine home with them", async () => {
  expect(existsSync(bobHome)).toBe(true);
  const left = await team.signed("POST", "/api/cloud/team/member-left", { email: BOB.email });
  expect(left.status, JSON.stringify(left.body)).toBe(200);
  expect(existsSync(bobHome)).toBe(false);
  expect(existsSync(ownerHome)).toBe(true);
}, hostTimeout(60_000));

it.runIf(posix)("My Cloud is unchanged: its engine runs in the server's HOME and keeps its transcripts there", async () => {
  const cloudHome = join(dirname(team.home), "cloud");
  credentials(cloudHome, "tok-home");
  const created = await fx.onCloud("POST", "/api/bots", { name: "Solo" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const solo = created.body.bot as { id: string; mainThreadId: string };
  rmSync(join(cloudHome, "dump.json"), { force: true });
  expect((await fx.onCloud("POST", `/api/bots/${solo.id}/messages`, { text: "Hello.", threadId: solo.mainThreadId })).status).toBe(202);
  await expect.poll(() => existsSync(join(cloudHome, "dump.json")), { timeout: 60_000, interval: 100 }).toBe(true);
  const seen = dumpOf(cloudHome);
  expect(seen.env.HOME).toBe(cloudHome);
  expect(seen.signedInAs).toBe("tok-home");
  await expect.poll(() => transcriptsUnder(join(cloudHome, ".claude", "projects")).length, { timeout: 30_000, interval: 100 }).toBeGreaterThan(0);
  expect(existsSync(join(cloudHome, ".openmausbot", "engine-homes"))).toBe(false);
}, hostTimeout(90_000));
