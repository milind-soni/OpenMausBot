// A bot's files when it goes to My Cloud and comes back, twice, over the app's own move: a file changed on this computer
// meanwhile keeps its name, with My Cloud's beside it, and only one nobody touched here gives way. No network.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cameBackHelpers, type Bot } from "../scripts/testing/came-back.ts";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

/** Both servers of the fixture carry this one name, which a file kept beside another is given. */
const NAMED = { OMB_ENVIRONMENT_LABEL: "Studio" };
let fx: CloudSendFixture;
beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-files-${randomBytes(8).toString("hex")}`, env: NAMED });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
}, hostTimeout(90_000));
afterAll(async () => { await fx?.close(); });

const { botOn, file } = cameBackHelpers(() => fx);
/** What the two moves wrote down and said, for a test that waits in vain. */
const said = () => [join(dirname(fx.journalFile), "bot-moves.json"), join(dirname(fx.journalFile), "place-moves.json")].map((path) => (existsSync(path) ? JSON.stringify(JSON.parse(readFileSync(path, "utf8")), null, 1) : "none"))
  .concat(fx.logs().split("\n").filter((line) => line.startsWith("[main")).slice(-15)).join("\n");
type Place = "desktop" | "cloud";
const write = (side: Place, bot: Bot, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) writeFileSync(file(side, bot, name), text); };
const files = (side: Place, bot: Bot) => Object.fromEntries(readdirSync(file(side, bot, "")).filter((name) => name.endsWith(".md") && name !== "MEMORY.md").sort().map((name) => [name, readFileSync(file(side, bot, name), "utf8")]));
/** Every text set aside for this bot on that side. */
const aside = (side: Place, bot: Bot) => {
  const root = join(fx.root, side, ".openmausbot", "move-back-kept");
  try { return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.parentPath.includes(bot.id)).map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8")).sort(); } catch { return []; }
};
async function goes(bot: Bot) {
  await fx.call("cloud-send:move-bots", "local", [bot.id]);
  await expect.poll(async () => (await botOn(fx.local, bot.id))?.movedTo?.state, { timeout: 60_000, interval: 100 }).toBe("moved").catch((error: Error) => { throw new Error(`${error.message}\n${said()}`); });
  await expect.poll(async () => (await botOn(fx.onCloud, bot.id))?.movedTo ?? null, { timeout: 30_000, interval: 100 }).toBeNull();
}
async function comesHome(bot: Bot) {
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(async () => (await botOn(fx.local, bot.id))?.movedTo ?? null, { timeout: 60_000, interval: 100 }).toBeNull().catch((error: Error) => { throw new Error(`${error.message}\n${said()}`); });
  await expect.poll(() => fx.placeMove.views().find((view) => view.bot.id === bot.id)?.state, { timeout: 30_000, interval: 100 }).toBe("done");
}
async function made(name: string, start: Record<string, string>) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  // One nobody has used stays where it is.
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}.` })).status).toBe(200);
  mkdirSync(file("desktop", bot, ""), { recursive: true });
  write("desktop", bot, start);
  return bot;
}
const START = { "both.md": "both 1\n", "dated.md": "dated 1\n", "here.md": "here 1\n", "still.md": "still 1\n", "there.md": "there 1\n" };

it("a file changed on this computer while its bot was away keeps its name; one only My Cloud changed takes its place; the next round trip changes nothing", async () => {
  const bot = await made("Vic", START);
  await goes(bot);
  write("cloud", bot, { "both.md": "both, on My Cloud\n", "there.md": "there, on My Cloud\n" });
  write("desktop", bot, { "both.md": "both, here\n", "here.md": "here, here\n", "dated.md": "dated, here\n" });
  // Unpacked with the date it had long before the bot left: its date says it is untouched, and it is not.
  utimesSync(file("desktop", bot, "dated.md"), new Date(2020, 1, 1), new Date(2020, 1, 1));
  await comesHome(bot);
  const home = {
    "both (Studio).md": "both, on My Cloud\n", "both.md": "both, here\n",
    "dated (Studio).md": "dated 1\n", "dated.md": "dated, here\n",
    "here (Studio).md": "here 1\n", "here.md": "here, here\n",
    "still.md": "still 1\n", "there.md": "there, on My Cloud\n",
  };
  expect(files("desktop", bot)).toEqual(home);
  expect(aside("desktop", bot), "only the one nobody touched here").toEqual(["there 1\n"]);

  await goes(bot);
  expect(files("cloud", bot), "it works there with the files it worked with here").toEqual(home);
  await comesHome(bot);
  expect(files("desktop", bot)).toEqual(home);
  expect(aside("desktop", bot)).toEqual(["there 1\n"]);

  // Changed on both sides once more: the name beside is taken by then, so My Cloud's gets the next one.
  await goes(bot);
  write("cloud", bot, { "both.md": "both, on My Cloud again\n", "there.md": "there, on My Cloud again\n" });
  write("desktop", bot, { "both.md": "both, here again\n" });
  await comesHome(bot);
  expect(files("desktop", bot)).toEqual({ ...home, "both.md": "both, here again\n", "both (Studio 2).md": "both, on My Cloud again\n", "there.md": "there, on My Cloud again\n" });
}, hostTimeout(600_000));

it("a bot that left with an older version, which wrote down nothing, keeps every file that differs, side by side, and stays so", async () => {
  const bot = await made("Old", START);
  await goes(bot);
  for (const side of ["cloud", "desktop"]) rmSync(join(fx.root, side, ".openmausbot", "move-files"), { recursive: true });
  write("cloud", bot, { "both.md": "both, on My Cloud\n", "there.md": "there, on My Cloud\n" });
  write("desktop", bot, { "both.md": "both, here\n", "here.md": "here, here\n" });
  await comesHome(bot);
  const home = {
    "both (Studio).md": "both, on My Cloud\n", "both.md": "both, here\n",
    "dated.md": "dated 1\n",
    "here (Studio).md": "here 1\n", "here.md": "here, here\n",
    "still.md": "still 1\n",
    "there (Studio).md": "there, on My Cloud\n", "there.md": "there 1\n",
  };
  expect(files("desktop", bot)).toEqual(home);
  expect(aside("desktop", bot), "nothing is set aside that nobody can say is older").toEqual([]);
  await goes(bot);
  expect(files("cloud", bot)).toEqual(home);
  await comesHome(bot);
  expect(files("desktop", bot)).toEqual(home);
  expect(aside("desktop", bot)).toEqual([]);
}, hostTimeout(600_000));

it("a folder the person puts in the place of the bot's keeps its name, though the disk says its files are older; a file that was the same in both places gives way", async () => {
  const bot = await made("Fay", { "same.md": "same 1\n" }), site = (side: Place) => Object.fromEntries(readdirSync(file(side, bot, "site")).map((name) => [name, readFileSync(file(side, bot, `site/${name}`), "utf8")]));
  mkdirSync(file("desktop", bot, "site"));
  write("desktop", bot, { "site/index.html": "as the bot left it", "site/style.css": "plain" });
  const own = join(fx.root, "own-site");
  mkdirSync(own);
  writeFileSync(join(own, "index.html"), "the person's own"); writeFileSync(join(own, "style.css"), "plain");
  await goes(bot); await comesHome(bot); await goes(bot);
  write("cloud", bot, { "site/index.html": "changed on My Cloud", "site/style.css": "changed too", "same.md": "same 2\n" });
  renameSync(file("desktop", bot, "site"), join(fx.root, "site-before"));
  renameSync(own, file("desktop", bot, "site"));
  await comesHome(bot);
  expect(site("desktop")).toEqual({ "index.html": "the person's own", "index (Studio).html": "changed on My Cloud", "style.css": "changed too" });
  expect(files("desktop", bot)).toEqual({ "same.md": "same 2\n" });
  expect(aside("desktop", bot)).toEqual(["plain", "same 1\n"]);
}, hostTimeout(600_000));

it("a file My Cloud renamed only in case arrives where the disk takes both for one name, and the move ends", async (context) => {
  const bot = await made("Ida", { "notes.md": "notes 1\n", "plan.md": "plan 1\n", "strasse.md": "way 1\n" });
  if (!existsSync(file("desktop", bot, "NOTES.md"))) context.skip();
  // Only some of these disks take "\u00df" and "ss" for one letter: with the same text the file is there either way.
  const oneName = existsSync(file("desktop", bot, "stra\u00dfe.md"));
  await goes(bot);
  renameSync(file("cloud", bot, "notes.md"), file("cloud", bot, "Notes.md"));
  renameSync(file("cloud", bot, "plan.md"), file("cloud", bot, "Plan.md"));
  renameSync(file("cloud", bot, "strasse.md"), file("cloud", bot, "stra\u00dfe.md"));
  writeFileSync(file("cloud", bot, "Plan.md"), "plan, on My Cloud\n");
  await comesHome(bot);
  expect(Object.values(files("desktop", bot))).toEqual(["notes 1\n", "plan, on My Cloud\n", "way 1\n"]);
  expect(existsSync(file("desktop", bot, "stra\u00dfe.md"))).toBe(oneName);
  expect(aside("desktop", bot)).toEqual(["plan 1\n"]);
  await goes(bot);
  expect(Object.keys(files("cloud", bot))).toHaveLength(3);
}, hostTimeout(600_000));

it("a file kept beside My Cloud's own on the way out keeps its name here on the way back, whatever became of it there", async () => {
  const before = { "edited.md": "1\n", "removed.md": "1\n", "stands.md": "1\n", "untouched.md": "1\n" }, bot = await made("Bes", before);
  await goes(bot); await comesHome(bot);
  const beside = ["edited", "removed", "untouched"], all = (text: string, name = (stem: string) => `${stem}.md`) => Object.fromEntries(beside.map((stem) => [name(stem), text]));
  // My Cloud's own changed there while the bot lived here: nobody can say which of the two is older.
  write("cloud", bot, all("My Cloud's\n")); write("desktop", bot, all("weeks of work here\n"));
  await goes(bot);
  expect(files("cloud", bot)).toEqual({ ...all("My Cloud's\n"), ...all("weeks of work here\n", (stem) => `${stem} (Studio).md`), "stands.md": "1\n" });
  write("cloud", bot, { "edited (Studio).md": "gone on with there\n", "stands.md": "2\n" });
  rmSync(file("cloud", bot, "removed (Studio).md"));
  await comesHome(bot);
  expect(files("desktop", bot)).toEqual({
    "edited (Studio 2).md": "My Cloud's\n", "edited (Studio).md": "gone on with there\n", "edited.md": "weeks of work here\n",
    "removed (Studio).md": "My Cloud's\n", "removed.md": "weeks of work here\n",
    "stands.md": "2\n",
    "untouched (Studio).md": "weeks of work here\n", "untouched.md": "My Cloud's\n",
  });
  expect(aside("desktop", bot), "what the bot left with at its own path, and what it brought along beside").toEqual(["1\n", "weeks of work here\n"]);
}, hostTimeout(600_000));

it("a folder renamed only in case here is one folder on My Cloud too, with every file under the name the bot's code gives it", async () => {
  const bot = await made("Cas", { "x.md": "x\n" });
  const tree = (side: Place) => Object.fromEntries((readdirSync(file(side, bot, "web"), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort().map((path) => [relative(file(side, bot, ""), path).split(sep).join("/"), readFileSync(path, "utf8")]));
  mkdirSync(file("desktop", bot, "web/button"), { recursive: true });
  write("desktop", bot, { "web/app.tsx": "import './button/index'", "web/button/index.tsx": "button 1", "web/button/style.css": "css 1", "web/logo.png": "png" });
  await goes(bot); await comesHome(bot);
  renameSync(file("desktop", bot, "web/button"), file("desktop", bot, "web/Button")); renameSync(file("desktop", bot, "web/logo.png"), file("desktop", bot, "web/Logo.png"));
  write("desktop", bot, { "web/app.tsx": "import './Button/index'", "web/Button/index.tsx": "button 2", "web/Button/new.tsx": "new" });
  const now = { "web/Button/index.tsx": "button 2", "web/Button/new.tsx": "new", "web/Button/style.css": "css 1", "web/Logo.png": "png", "web/app.tsx": "import './Button/index'" };
  await goes(bot);
  // A disk that takes both for one name keeps the one it has: the import finds it all the same.
  const oneName = existsSync(file("cloud", bot, "WEB")), said = (files: Record<string, string>) => (oneName ? Object.fromEntries(Object.entries(files).map(([name, text]) => [name.toLowerCase(), text])) : files);
  expect(said(tree("cloud"))).toEqual(said(now));
  expect(readdirSync(file("cloud", bot, "web"))).toHaveLength(3);
  // Worked on there under the new name, and home again: nothing comes back under the old one.
  writeFileSync(file("cloud", bot, "web/Button/style.css"), "css 2");
  await comesHome(bot);
  expect(tree("desktop")).toEqual({ ...now, "web/Button/style.css": "css 2" });
  expect(aside("desktop", bot)).toEqual(["css 1"]);
  renameSync(file("desktop", bot, "web/Button"), file("desktop", bot, "web/button"));
  await goes(bot);
  expect(readdirSync(file("cloud", bot, "web")), "and back").toHaveLength(3);
  if (!oneName) expect(Object.keys(tree("cloud"))).toContain("web/button/style.css");
}, hostTimeout(600_000));
