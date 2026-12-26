import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { jsonLines } from "./json-lines.ts";

it("leaves out a line its writer has not ended", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-json-lines-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "log.jsonl");
  expect(jsonLines(log)).toEqual([]);
  writeFileSync(log, '{"turn":1}\n{"reply":"hal');
  expect(jsonLines(log)).toEqual([{ turn: 1 }]);
  appendFileSync(log, 'f"}\n');
  expect(jsonLines(log)).toEqual([{ turn: 1 }, { reply: "half" }]);
});
