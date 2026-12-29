import { describe, expect, it } from "vitest";
import { createCallTurns } from "./mcp-call-turns.ts";

const call = (id: number | string, name = "click") => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const key = (id: number | string) => JSON.stringify(id);

function connection() {
  const written: string[] = [];
  return { written, turns: createCallTurns((line) => written.push(line)) };
}

describe("createCallTurns", () => {
  it("sends the next call only once the one before was answered, in order", () => {
    const { written, turns } = connection();
    for (const id of [1, "omb-bridge-1", 2]) turns.send(call(id));
    expect(written).toEqual([call(1)]);
    turns.answered(key(1));
    expect(written).toEqual([call(1), call("omb-bridge-1")]);
    turns.answered(key("omb-bridge-1"));
    turns.answered(key(2));
    expect(written).toEqual([call(1), call("omb-bridge-1"), call(2)]);
    turns.send(call(3));
    expect(written.at(-1)).toBe(call(3));
  });

  it("goes on after the running call's answer only, and tells a number id from a text one", () => {
    const { written, turns } = connection();
    turns.send(call(1));
    turns.send(call(2));
    for (const other of [undefined, key(2), key("1")]) turns.answered(other);
    expect(written).toEqual([call(1)]);
    turns.answered(key(1));
    turns.answered(key(1));
    expect(written).toEqual([call(1), call(2)]);
  });

  it("knows a call by its method however that is written", () => {
    const { written, turns } = connection();
    const escaped = call(2).replace("tools/call", "tools\\/call");
    expect(JSON.parse(escaped)).toEqual(JSON.parse(call(2)));
    turns.send(call(1));
    turns.send(escaped);
    expect(written).toEqual([call(1)]);
    turns.answered(key(1));
    expect(written).toEqual([call(1), escaped]);
  });

  it("lets every other frame pass a running call", () => {
    const { written, turns } = connection();
    turns.send(call(1));
    const others = [
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "tools/call" } }),
      'not json "tools/call"',
    ];
    for (const line of others) turns.send(line);
    expect(written).toEqual([call(1), ...others]);
  });

  it("says when every call went out", async () => {
    const { written, turns } = connection();
    await turns.allSent();
    turns.send(call(1));
    await turns.allSent();
    turns.send(call(2));
    let sent = false;
    const all = turns.allSent().then(() => { sent = true; });
    await Promise.resolve();
    expect(sent).toBe(false);
    turns.answered(key(1));
    await all;
    expect(written).toEqual([call(1), call(2)]);
  });

  it("sends nothing that waited once the connection is gone", async () => {
    const { written, turns } = connection();
    turns.send(call(1));
    turns.send(call(2));
    const all = turns.allSent();
    turns.close();
    await all;
    turns.answered(key(1));
    expect(written).toEqual([call(1)]);
  });
});
