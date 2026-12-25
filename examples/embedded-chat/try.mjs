// Tries the chat example on this computer with one command, with no AI key and no account:
//
//   curl -fsSL https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/try.mjs | node
//
// It makes the folder mausbot-chat-demo with the example, the SDK and a MausBot server from npm, makes one bot, and opens
// the page. The answers are scripted, because no AI is connected: everything else is what your own product would run.
// Ctrl+C stops it all. Deleting the folder removes it.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const SOURCE = "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/";
const FILES = ["package.json", "server.mjs", "your-product.mjs", "index.html"];

if (Number(process.versions.node.split(".")[0]) < 24) {
  console.error(`The MausBot server needs Node 24 or newer. This is ${process.version}.`);
  process.exit(1);
}

const folder = resolve("mausbot-chat-demo");
const own = join(folder, ".mausbot");
const keys = join(own, "north-sales.json");
const omb = join(folder, "node_modules", "openmausbot", "cli.js");
// A home of its own and no programs but the system's: the server here never sees your sign-ins, a MausBot you already use
// or the AI programs you have installed, which it would otherwise start to ask their versions. OMB_TEST_SEALED_PATH is the
// server's own switch for looking nowhere else.
const home = join(own, "home");
const PATH = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin:/bin:/usr/sbin:/sbin";
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
  OMB_DATA_DIR: join(own, "data"), OMB_TEST_SEALED_PATH: "1" };
for (const name of Object.keys(env)) if (name.toUpperCase() === "PATH") delete env[name];
env.PATH = PATH;
for (const name of ["OPENMAUSBOT_URL", "OPENMAUSBOT_TOKEN", "OMB_PORT"]) delete env[name];

const children = new Set();
function start(args, options) {
  const child = spawn(process.execPath, args, { cwd: folder, env, stdio: ["ignore", "pipe", "pipe"], ...options });
  child.said = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => { child.said += chunk; });
  children.add(child);
  child.done = new Promise((done) => child.once("error", () => done(1)).once("close", (code) => { children.delete(child); done(code ?? 1); }));
  return child;
}
function stop(why) {
  if (why) console.error(why);
  for (const child of children) child.kill();
  process.exit(why ? 1 : 0);
}
process.once("SIGINT", () => stop()).once("SIGTERM", () => stop());

async function run(what, args, options) {
  const child = start(args, options);
  if (await child.done) stop(`${what} failed.\n${child.said}\nTo start over, delete ${folder} and run the command again.`);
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

console.log(`Setting up in ${folder}`);
mkdirSync(home, { recursive: true });
const beside = import.meta.url.startsWith("file:") && import.meta.url.endsWith("/try.mjs") ? new URL("./", import.meta.url) : undefined;
for (const file of FILES) {
  const to = join(folder, file);
  if (existsSync(to)) continue;
  if (beside) { copyFileSync(new URL(file, beside), to); continue; }
  const answer = await fetch(SOURCE + file).catch(() => undefined);
  if (!answer?.ok) stop(`Could not download ${file}.`);
  writeFileSync(to, await answer.text());
}

if (!existsSync(omb)) {
  console.log("Installing the SDK and the server from npm (about 200 MB)");
  // --omit=optional leaves out what this demo does not use: AI programs, the Data engine and picture drawing. --no-save keeps the example's own package.json.
  const install = ["install", "--no-save", "--omit=optional", "--no-audit", "--no-fund", "--no-update-notifier", "openmausbot@^0.1.217"];
  // A shell, because npm is a script on Windows. Every word above is fixed.
  const child = spawn(`npm ${install.join(" ")}`, { cwd: folder, shell: true, stdio: ["ignore", "ignore", "inherit"] });
  children.add(child);
  const code = await new Promise((done) => child.once("error", () => done(1)).once("close", done));
  children.delete(child);
  if (code) stop("npm could not install them.");
}

console.log("Starting the server and its first bot");
const provider = await listen(scriptedProvider());
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const server = start([omb, "serve", "--no-pair", "--port", String(port)], { env: { ...env, OMB_WEBHOOK_PORT: String(await freePort()) } });
void server.done.then(() => stop(`The server stopped.\n${server.said}`));
while (!(await fetch(`${url}/api/bots?messages=0`).catch(() => undefined))?.ok) await new Promise((done) => setTimeout(done, 200));

const secret = join(own, "scripted-key");
writeFileSync(secret, "not-a-real-key");
await run("Connecting the scripted answers", [omb, "engine", "set", "openai-compatible", "--key-file", secret, "--base-url", `http://127.0.0.1:${provider}/v1`, "--rotate", "--url", url]);
// The keys name the server's port, which is new on every start, so they are too.
const again = existsSync(keys);
await run("Making the bot", [omb, "platform", again ? "rotate" : "provision", "north-sales", "--tenant", "north", "--out", keys, "--url", url,
  ...(again ? ["--force"] : ["--name", "Piper", "--instructions", "Answer questions about enquiries, briefly.", "--model", "openaiCompat/scripted"])]);

const example = start(["server.mjs", keys], { env: { ...process.env, HOST: "", PORT: String(await freePort(Number(process.env.PORT) || 3000)) }, stdio: ["ignore", "pipe", "inherit"] });
void example.done.then(() => stop("The example stopped."));
example.stdout.on("data", () => {
  const address = /Open (http\S+)/.exec(example.said)?.[1];
  if (!address || example.opened) return;
  example.opened = true;
  console.log(`\nReady: ${address}\nThe answers are scripted. To use a real AI, see "Use your own server" in\nhttps://github.com/milind-soni/OpenMausBot/tree/main/examples/embedded-chat\nCtrl+C stops it.`);
  if (process.env.BROWSER === "none") return;
  const [command, ...args] = { darwin: ["open"], win32: ["cmd", "/c", "start", ""] }[process.platform] ?? ["xdg-open"];
  spawn(command, [...args, address], { stdio: "ignore", detached: true }).once("error", () => {}).unref();
});
