import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchVerificationServer, runControlOmb } from "./control-omb.ts";
import { mountPreview } from "./testing/preview-fixture.ts";
import { removeTempDir, waitForExit } from "../server/testing/cleanup.ts";

const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
const evidence = join(process.cwd(), ".omb-scratch", "point-verification");
mkdirSync(evidence, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "omb-point-ui-"));
let preview: Awaited<ReturnType<typeof mountPreview>> | undefined;
let child: ReturnType<typeof spawn> | undefined;
try {
  const made = await runControlOmb(["new-bot", "--name", "Point fixture"], { env: { OPENMAUSBOT_URL: fixture.info.url } }) as { bot: { id: string } };
  writeFileSync(join(fixture.info.dataDir, "room-plan.json"), JSON.stringify({ [made.bot.id]: { steps: [], reply: "The selected review card is ready." } }));
  preview = await mountPreview(fixture, { entry: "/scripts/testing/point-preview.tsx", route: "/__point.html", title: "Isolated Show and tell", logLevel: "silent" });
  child = spawn(createRequire(import.meta.url)("electron"), ["scripts/testing/point-ui-smoke.cjs", `${preview.previewUrl}?bot=${made.bot.id}`, evidence, profile], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", data => { output += data; }); child.stderr!.on("data", data => { output += data; });
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => { child?.kill("SIGTERM"); reject(new Error("Point UI smoke timed out")); }, 120_000);
    child!.on("error", reject); child!.on("exit", code => { clearTimeout(timer); resolve(code); });
  });
  writeFileSync(join(evidence, "after.log"), output);
  if (code !== 0) throw new Error(output);
  const turns = readFileSync(join(fixture.info.dataDir, "room-plan.json.evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.botId === made.bot.id && row.prompt !== undefined);
  assert.equal(turns.length, 2);
  for (const turn of turns) assert.match(JSON.stringify(turn.prompt), /picture crop: x 160, y 150, 440×370 display points/);
  const bots = await fetch(`${fixture.info.url}/api/bots?messages=0`).then(response => response.json());
  writeFileSync(join(evidence, "fixture-state.json"), JSON.stringify(bots, null, 2));
  console.log(JSON.stringify({ evidence, serverLog: fixture.info.logPath, ok: true }));
} finally {
  if (child && child.exitCode === null) await waitForExit(child, { signal: "SIGTERM" });
  await preview?.close(); await fixture.close(); await removeTempDir(profile);
}
