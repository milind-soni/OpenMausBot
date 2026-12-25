// Tries the chat example on this computer with one command, with no AI key and no account:
//
//   curl -fsSL https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/try.mjs | node
//
// It makes the folder mausbot-chat-demo with the example, the SDK and a MausBot server from npm, makes one bot, and opens
// the page. The answers are scripted, because no AI is connected: everything else is what your own product would run.
// Ctrl+C stops it all. Deleting the folder removes it.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const SOURCE = "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/";
const FILES = ["package.json", "server.mjs", "your-product.mjs", "index.html"];
// Exactly this version: the environment below was tried with it. The SDK's is in package.json.
const SERVER = "openmausbot@0.1.217";

if (Number(process.versions.node.split(".")[0]) < 24) {
  console.error(`The MausBot server needs Node 24 or newer. This is ${process.version}.`);
  process.exit(1);
}

const folder = resolve("mausbot-chat-demo");
const own = join(folder, ".mausbot");
const data = join(own, "data"), home = join(own, "home"), programs = join(own, "no-programs");
const keys = join(own, "north-sales.json"), installed = join(own, "installed"), running = join(own, "running.json");
const omb = join(folder, "node_modules", "openmausbot", "cli.js");

// A MausBot server looks for the AI programs on its computer and starts them, with the keys and sign-ins it finds. This
// one must not touch yours, so it gets a home of its own, an empty folder as PATH and no setting but these.
// OMB_TEST_SEALED_PATH, the server's own switch for its tests, keeps it from looking in the usual install folders too.
const env = {
  HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
  PATH: programs, OMB_DATA_DIR: data, OMB_TEST_SEALED_PATH: "1",
};
for (const name of ["LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "SystemRoot"]) if (process.env[name]) env[name] = process.env[name];

const children = new Set();
function start(command, args, options) {
  const child = spawn(command, args, { cwd: folder, env, stdio: ["ignore", "pipe", "pipe"], ...options });
  child.said = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => { child.said += chunk; });
  children.add(child);
  child.done = new Promise((done) => child.once("error", () => done(1)).once("close", (code) => done(code ?? 1))).finally(() => children.delete(child));
  return child;
}

let stopping;
/** Ends what was started here and then this program, so that the next start finds nothing still running. */
function stop(why) {
  if (why && !stopping) console.error(why);
  for (const child of children) child.kill();
  return stopping ??= Promise.all([...children].map((child) => child.done)).then(() => process.exit(why ? 1 : 0));
}
// SIGHUP is a closed terminal. A second Ctrl+C does not wait.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => stop());

async function run(what, args) {
  const child = start(process.execPath, args);
  if (await child.done) await stop(`${what} failed.\n${child.said}\nTo start over, delete ${folder} and run the command again.`);
}

const listen = (server, port = 0) => new Promise((done, failed) => {
  server.once("error", failed).listen(port, "127.0.0.1", () => done(server.address().port));
});
async function freePort(wanted = 0) {
  const probe = createServer();
  const port = await listen(probe, wanted).catch(() => undefined);
  if (port === undefined) return freePort();
  await new Promise((done) => probe.close(done));
  return port;
}

/** In place of an AI provider. It says that it is one, and repeats the facts the bot received. */
function scriptedProvider() {
  return createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!raw) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "scripted" }] }));
    const said = JSON.stringify(JSON.parse(raw).messages?.at(-1)?.content ?? "");
    const facts = [...said.matchAll(/- ([^\\"]+)/g)].map(([, fact]) => `- ${fact}`);
    const content = "This answer is scripted: no AI is connected yet. Your question reached the bot with what the product knows about this record:"
      + `\n\n${facts.join("\n")}\n\nWith an AI key, the bot answers from these facts.`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
}

/** The copy that runs in this folder already, if there is one: its process is there, and its page answers once it has one.
 * After a crash the same process number can be another program's. */
async function otherCopy() {
  try {
    const { pid, address } = JSON.parse(readFileSync(running, "utf8"));
    process.kill(pid, 0); // Signal 0 only asks.
    if (address) await fetch(address);
    if (pid !== process.pid) return address ?? `process ${pid}`;
  } catch {}
}

if (existsSync(folder) && !existsSync(own)) await stop(`${folder} is not from this demo, so it was left as it is. Run the command in another folder.`);
const other = await otherCopy();
if (other) await stop(`The demo is already running: ${other}\nTo start it anew, stop that one with Ctrl+C first. If it is not running, delete ${running}`);

console.log(`Setting up in ${folder}`);
for (const path of [home, programs]) mkdirSync(path, { recursive: true });
const runningHere = (address) => writeFileSync(running, JSON.stringify({ pid: process.pid, address }));
runningHere();
process.once("exit", () => {
  for (const child of children) child.kill();
  rmSync(running, { force: true });
});

const beside = import.meta.url.startsWith("file:") && import.meta.url.endsWith("/try.mjs") ? new URL("./", import.meta.url) : undefined;
for (const file of FILES) {
  const to = join(folder, file);
  if (existsSync(to)) continue;
  if (beside) { copyFileSync(new URL(file, beside), to); continue; }
  const answer = await fetch(SOURCE + file).catch(() => undefined);
  if (!answer?.ok) await stop(`Could not download ${file}.`);
  writeFileSync(to, await answer.text());
}

// The marker is written once npm is done. An install that was cut off can leave half packages, and npm takes those for
// whole ones, so it starts from nothing.
if (!existsSync(installed) || readFileSync(installed, "utf8") !== SERVER) {
  console.log("Installing the SDK and the server from npm (about 200 MB)");
  rmSync(join(folder, "node_modules"), { recursive: true, force: true });
  // --omit=optional leaves out what this demo does not use: AI programs, the Data engine and picture drawing. --no-save keeps the example's own package.json.
  const install = ["install", "--no-save", "--omit=optional", "--no-audit", "--no-fund", "--no-update-notifier", SERVER];
  // npm runs with your own settings. On Windows it is a script and needs a shell; every word above is fixed.
  const windows = process.platform === "win32";
  const npm = start(windows ? `npm ${install.join(" ")}` : "npm", windows ? [] : install, { env: process.env, shell: windows, stdio: ["ignore", "ignore", "inherit"] });
  if (await npm.done || stopping) await stop("npm could not install them.");
  writeFileSync(installed, SERVER);
}

console.log("Starting the server and its first bot");
// The keys are the last thing the first start makes. Without them it was cut off, and may have left half a bot.
const again = existsSync(keys);
if (!again) rmSync(data, { recursive: true, force: true });
const provider = await listen(scriptedProvider());
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const server = start(process.execPath, [omb, "serve", "--no-pair", "--port", String(port)], { env: { ...env, OMB_WEBHOOK_PORT: String(await freePort()) } });
void server.done.then(() => stop(`The server stopped.\n${server.said}`));
while (!(await fetch(`${url}/api/bots?messages=0`).catch(() => undefined))?.ok) await new Promise((done) => setTimeout(done, 200));

const secret = join(own, "scripted-key");
writeFileSync(secret, "not-a-real-key");
await run("Connecting the scripted answers", [omb, "engine", "set", "openai-compatible", "--key-file", secret, "--base-url", `http://127.0.0.1:${provider}/v1`, "--rotate", "--url", url]);
// The keys name the server's port, which is new on every start, so they are too.
await run("Making the bot", [omb, "platform", again ? "rotate" : "provision", "north-sales", "--tenant", "north", "--out", keys, "--url", url,
  ...(again ? ["--force"] : ["--name", "Piper", "--instructions", "Answer questions about enquiries, briefly.", "--model", "openaiCompat/scripted"])]);

const example = start(process.execPath, ["server.mjs", keys], { env: { ...env, PORT: String(await freePort(Number(process.env.PORT) || 3000)) }, stdio: ["ignore", "pipe", "inherit"] });
void example.done.then(() => stop("The example stopped."));
example.stdout.on("data", () => {
  const address = /Open (http\S+)/.exec(example.said)?.[1];
  if (!address || example.opened) return;
  example.opened = true;
  runningHere(address);
  console.log(`\nReady: ${address}\nThe answers are scripted. To use a real AI, see "Use your own server" in\nhttps://github.com/milind-soni/OpenMausBot/tree/main/examples/embedded-chat\nCtrl+C stops it.`);
  if (process.env.BROWSER === "none") return;
  const [command, ...args] = { darwin: ["open"], win32: ["cmd", "/c", "start", ""] }[process.platform] ?? ["xdg-open"];
  spawn(command, [...args, address], { stdio: "ignore", detached: true }).once("error", () => {}).unref();
});
