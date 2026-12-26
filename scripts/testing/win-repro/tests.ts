// Temporary (experiment branch only). plan.json's "tests" names an engine and the repository's own browser tests to run
// against it, one file at a time; what each test said is written down.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { engine, note, out } from "./kit.ts";

const plan = JSON.parse(readFileSync(new URL("./plan.json", import.meta.url), "utf8")) as { tests?: Array<{ engine: string; files: string[]; launcher?: string }>; stopAfterMs?: number };
const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const begun = Date.now();
const vitest = join(process.cwd(), "node_modules", "vitest", "vitest.mjs");
if (!existsSync(vitest)) throw new Error("no vitest here");

function run(file: string, enginePath: string, report: string): Promise<{ code: number | null; said: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [vitest, "run", file, "--no-file-parallelism", "--reporter=verbose", "--reporter=json", `--outputFile.json=${report}`], {
      env: { ...process.env, OMB_DATA_DIR: undefined, OMB_UI_E2E: "1", OMB_AGENT_BROWSER_PATH: enginePath, AGENT_BROWSER_EXECUTABLE_PATH: chrome, OMB_CHROME_PATH: chrome, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { said += String(chunk); process.stdout.write(chunk); });
    const limit = setTimeout(() => { said += "\n[stopped after 150 s]"; child.kill(); }, 150_000);
    child.on("close", (code) => { clearTimeout(limit); done({ code, said }); });
  });
}

for (const { engine: name, files } of plan.tests ?? []) {
  const enginePath = await engine(name);
  const folder = join(out, "tests", name);
  mkdirSync(folder, { recursive: true });
  for (const file of files) {
    if (Date.now() - begun > (plan.stopAfterMs ?? 540_000)) { note(name, "not run, out of time", { file }); continue; }
    const started = Date.now();
    const short = file.split("/").at(-1)!.replace(".test.ts", "");
    const report = join(folder, `${short}.json`);
    const { code, said } = await run(file, enginePath, report);
    writeFileSync(join(folder, `${short}.txt`), said);
    let results: string[] = [];
    try {
      const parsed = JSON.parse(readFileSync(report, "utf8")) as { testResults: Array<{ assertionResults: Array<{ status: string; title: string; duration?: number | null; failureMessages?: string[] }> }> };
      results = parsed.testResults.flatMap((result) => result.assertionResults).map((test) => `${test.status} ${Math.round(test.duration ?? 0)} ms: ${test.title}${test.failureMessages?.length ? ` -- ${test.failureMessages.join(" ").slice(0, 700)}` : ""}`);
    } catch { /* no report */ }
    note(name, file, { ms: Date.now() - started, ok: code === 0, results });
  }
}
process.exit(0);
