import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HOOK = join("scripts", "testing", "bench-server-tally.mjs");
const TIMES = 5;

const WRITER = `
import { appendFileSync, closeSync, existsSync, openSync, promises, writeFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const [checkout, out] = process.argv.slice(2);
const command = JSON.stringify({ command: checkout + "/bin/tool", note: "é" });
writeFileSync("text.json", command.repeat(${TIMES}));
writeFileSync("buffer.json", Buffer.from(command.repeat(${TIMES})));
await promises.writeFile("promise.json", command);
const handle = await promises.open("handle.json", "w");
await handle.writeFile(Buffer.from(command));
await handle.close();
const file = openSync("descriptor.json", "w");
writeSync(file, command);
writeSync(file, Buffer.from(command));
closeSync(file);
appendFileSync("large.log", checkout + "x".repeat(70_000));
const database = new DatabaseSync("rows.db");
database.exec("CREATE TABLE notes (text)");
const insert = database.prepare("INSERT INTO notes VALUES (?)");
insert.run("one");
insert.run("two");
database.prepare("SELECT text FROM notes").all();
database.close();
await new Promise((resolve) => { const timer = setInterval(() => { clearInterval(timer); resolve(); }, 1); });
process.kill(process.pid, "SIGUSR2");
while (!existsSync(out)) await new Promise((resolve) => setImmediate(resolve));
`;

describe.skipIf(process.platform === "win32")("the write tally of the desktop benchmark", () => {
  let folder = "";
  beforeAll(() => { folder = realpathSync(mkdtempSync(join(tmpdir(), "omb-tally-"))); });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  function tallyOf(name: string) {
    const checkout = join(folder, name), out = join(checkout, "tally.json"), writer = join(checkout, "writer.mjs");
    mkdirSync(join(checkout, "scripts", "testing"), { recursive: true });
    cpSync(join(import.meta.dirname, "bench-server-tally.mjs"), join(checkout, HOOK));
    writeFileSync(writer, WRITER);
    execFileSync(process.execPath, ["--import", pathToFileURL(join(checkout, HOOK)).href, writer, checkout, out],
      { cwd: checkout, env: { ...process.env, OMB_BENCH_TALLY: out } });
    const { writes, statements, fired } = JSON.parse(readFileSync(out, "utf8")) as { writes: Record<string, { bytes: number; calls: number }>; statements: number; fired: Record<string, number> };
    return { checkout, writes, statements, timers: Object.keys(fired).map((timer) => timer.replace(/:\d+:\d+$/, "")) };
  }

  it("counts each write and each database statement once, and the same bytes and timers in a checkout with a longer path", () => {
    const short = tallyOf("a"), long = tallyOf(join("server", "a-much-longer-folder-name"));
    const command = Buffer.byteLength(JSON.stringify({ command: "/bin/tool", note: "é" }));
    const small = {
      "text.json": { bytes: command * TIMES, calls: 1 },
      "buffer.json": { bytes: command * TIMES, calls: 1 },
      "promise.json": { bytes: command, calls: 1 },
      "handle.json": { bytes: command, calls: 1 },
      "descriptor.json": { bytes: command * 2, calls: 2 },
    };

    for (const { checkout, writes, statements, timers } of [short, long]) {
      expect(writes).toEqual({ ...small, "large.log": { bytes: Buffer.byteLength(checkout) + 70_000, calls: 1 } });
      expect(statements).toBe(3);
      expect(timers).toEqual(["interval:1:writer.mjs"]);
    }
  });
});
