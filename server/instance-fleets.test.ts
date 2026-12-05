import { describe, expect, it } from "vitest";

import type { InstanceConfigMap } from "./contracts.ts";
import { withoutServerWideSignIns } from "./instance-fleets.ts";

const fleet = (): InstanceConfigMap => ({
  chatgpt: { driver: "codex" },
  chatgptChat: { driver: "chatgptChat" },
  work: { driver: "chatgptChat", config: { account: "chatgpt" } },
});

describe("a ChatGPT sign-in shared by the whole server", () => {
  it("is offered on one person's server", () => {
    expect(Object.keys(withoutServerWideSignIns(fleet(), { team: false, shared: false }))).toEqual(["chatgpt", "chatgptChat", "work"]);
  });

  it("is never offered on a server shared with members", () => {
    expect(Object.keys(withoutServerWideSignIns(fleet(), { team: false, shared: true }))).toEqual(["chatgpt"]);
  });

  it("is never offered on a Team Cloud", () => {
    expect(Object.keys(withoutServerWideSignIns(fleet(), { team: true, shared: false }))).toEqual(["chatgpt"]);
  });
});
