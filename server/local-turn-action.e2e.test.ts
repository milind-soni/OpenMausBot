import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runLocalAction, type LocalActionTurn } from "./local-turn-action.ts";

const turn: LocalActionTurn = {
  bot_id: "fixture-bot", thread_id: "fixture-office", generation: "fixture-generation",
  provider_turn_id: "fixture-provider", native_handoff_id: "fixture-handoff",
};

async function withAction(body: string, recheck: () => boolean, signal?: AbortSignal) {
  expect(runLocalAction).toBeTypeOf("function");
  const root = mkdtempSync(join(tmpdir(), "omb-local-action-"));
  try {
    const program = join(root, "local-action-fixture");
    writeFileSync(program, `#!${process.execPath}
const { Socket } = require("node:net");
const { createInterface } = require("node:readline");
const control = new Socket({ fd: 3, readable: true, writable: true });
const reader = createInterface({ input: control });
const lines = reader[Symbol.asyncIterator]();
const result = (value) => process.stdout.write(JSON.stringify({ schema: "local-turn-action/result-v1", result: value }) + "\\n");
async function main() {
  const start = JSON.parse((await lines.next()).value);
  if (start.schema !== "local-turn-action/start-v1") throw new Error("wrong start frame");
  ${body}
  reader.close();
  control.destroy();
}
main().catch(() => { process.exitCode = 1; control.destroy(); });
`, { mode: 0o700 });
    return await runLocalAction(program, { turn, payload: { request: "benign" }, recheck }, signal);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "linux")("native local action FD 3", () => {
  it("sends an opaque start and exactly one checked reply without passing the server environment", async () => {
    let callbacks = 0;
    const outcome = await withAction(`
      control.write(JSON.stringify({schema:"local-turn-action/recheck-v1", nonce:start.nonce}) + "\\n");
      const answer = JSON.parse((await lines.next()).value);
      result({start: start.turn, request: start.payload.request, answer: answer.decision,
        matching: answer.schema === "local-turn-action/decision-v1" && answer.nonce === start.nonce,
        env: Object.keys(process.env).sort()});
    `, () => { callbacks++; return true; });
    expect(callbacks).toBe(1);
    expect(outcome).toEqual({ outcome: "completed", result: {
      start: turn, request: "benign", answer: "allow", matching: true, env: ["LANG", "PATH"],
    } });
  });

  it("declines a stale turn and rejects contradictory or partial result frames", async () => {
    const denied = await withAction(`
      control.write(JSON.stringify({schema:"local-turn-action/recheck-v1", nonce:start.nonce}) + "\\n");
      result({answer:JSON.parse((await lines.next()).value).decision});
    `, () => false);
    expect(denied).toEqual({ outcome: "completed", result: { answer: "refuse" } });
    const partial = await withAction(`process.stdout.write('{"schema":"local-turn-action/result-v1","result":{}}');`, () => false);
    expect(partial).toEqual({ outcome: "unknown" });
    const duplicate = await withAction("result({a:1}); result({a:2});", () => false);
    expect(duplicate).toEqual({ outcome: "unknown" });
  });

  it("never checks a callback with duplicate fields or a different nonce", async () => {
    let callbacks = 0;
    for (const frame of [
      "JSON.stringify({schema:'local-turn-action/recheck-v1',nonce:'different'})",
      "`{\"schema\":\"local-turn-action/recheck-v1\",\"nonce\":\"different\",\"nonce\":${JSON.stringify(start.nonce)}}`",
    ]) {
      const outcome = await withAction(`
        control.write(${frame} + "\\n");
        await lines.next();
      `, () => { callbacks++; return true; });
      expect(outcome).toEqual({ outcome: "unknown" });
    }
    expect(callbacks).toBe(0);
  });

  it("settles an in-flight helper as unknown when the exact owner aborts", async () => {
    const owner = new AbortController();
    let callbacks = 0;
    const outcome = await withAction(`
      control.write(JSON.stringify({schema:"local-turn-action/recheck-v1", nonce:start.nonce}) + "\\n");
      await lines.next();
      result({answer:"late"});
    `, () => {
      callbacks++;
      owner.abort();
      return true;
    }, owner.signal);
    expect(callbacks).toBe(1);
    expect(outcome).toEqual({ outcome: "unknown" });
  });
});
