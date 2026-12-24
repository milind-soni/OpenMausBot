import { describe, expect, it } from "vitest";

import { localServerTurn } from "./local-server-queue.ts";

describe("localServerTurn", () => {
  it("serializes calls to the same server by default", async () => {
    const url = "http://127.0.0.1:8080/v1";
    const first = localServerTurn(url);
    expect(await first).toBeTypeOf("function");
    const second = localServerTurn(url);
    let done = false;
    void second.then((r) => { done = true; void r; }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    (await first)();
    (await second)();
  });

  it("lets a raised concurrency serve several at once", async () => {
    const url = "http://127.0.0.1:8081/v1";
    const held: Array<() => void> = [];
    for (let i = 0; i < 4; i++) held.push(await localServerTurn(url, undefined, 4));
    const fifth = localServerTurn(url, undefined, 4);
    let done = false;
    void fifth.then((r) => { done = true; void r; }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    for (const release of held) release();
    (await fifth)();
  });

  it("clamps a non-positive concurrency to one slot", async () => {
    const url = "http://127.0.0.1:8082/v1";
    const first = await localServerTurn(url, undefined, 0);
    const second = localServerTurn(url, undefined, 0);
    let done = false;
    void second.then((r) => { done = true; void r; }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    first();
    (await second)();
  });
});
