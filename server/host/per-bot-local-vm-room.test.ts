import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import * as container from "../container-computer.ts";
import { perBotLocalVmTarget, type ContainerComputerStatus, type LocalVmTarget } from "../container-computer.ts";
import { createPerBotLocalVmRoom } from "./per-bot-local-vm-room.ts";

vi.mock("../container-computer.ts", async (actual) => ({
  ...(await actual<typeof import("../container-computer.ts")>()),
  containerComputerExists: vi.fn(),
  containerComputerStatus: vi.fn(),
  containerComputerAction: vi.fn(),
}));
vi.mock("../local-vm-profiles.ts", () => ({ keepFirefoxProfileBeforeRemove: vi.fn(async () => "none") }));

const holder = perBotLocalVmTarget("holder");
const cfg = { localVm: { mode: "per-bot", maxInstances: 1 } } as AppConfig;
const stopped = { container: "stopped", managed: true, stopped_at: "2026-12-01T01:00:00Z" } as ContainerComputerStatus;
const running = { container: "running", managed: true, stopped_at: null } as ContainerComputerStatus;
const longIdle = () => Date.now() - 60 * 60_000;

function room(onStatus: () => void = () => {}, holderStatus: ContainerComputerStatus = stopped) {
  const lifecycleBusy = new Set<string>();
  const holds = new Set<string>();
  const seen: { step: string; reserved: boolean }[] = [];
  vi.mocked(container.containerComputerExists).mockImplementation(async (_runtime, target) => target.key === holder.key);
  vi.mocked(container.containerComputerStatus).mockImplementation(async (_runner, _platform, target) => {
    if (target?.key === holder.key) { seen.push({ step: "status", reserved: lifecycleBusy.has(holder.key) }); onStatus(); }
    return holderStatus;
  });
  vi.mocked(container.containerComputerAction).mockImplementation(async (action, _runner, _platform, target) => {
    seen.push({ step: action, reserved: lifecycleBusy.has((target as LocalVmTarget).key) });
    return { ...stopped, container: "missing" };
  });
  const removed = vi.fn();
  const activity = new Map<string, number>([[holder.key, longIdle()]]);
  const perBot = createPerBotLocalVmRoom({
    cfg: () => cfg,
    bots: () => [{ id: "holder", name: "Holder" }, { id: "taker", name: "Taker" }],
    lifecycleBusy,
    held: (target) => holds.has(target.key),
    lastActivity: (target) => activity.get(target.key) ?? null,
    removed,
  });
  return { perBot, lifecycleBusy, holds, seen, removed, activity };
}

beforeEach(() => vi.clearAllMocks());

describe("making room for a per-bot desktop", () => {
  it("removes the stopped desktop while it stays reserved, so a control take is refused throughout", async () => {
    const { perBot, lifecycleBusy, seen, removed } = room();

    expect(await perBot.problem("docker", () => true)).toBeNull();
    expect(seen.slice(1)).toEqual([{ step: "status", reserved: true }, { step: "remove", reserved: true }]);
    expect(removed).toHaveBeenCalledWith(holder);
    expect(lifecycleBusy.has(holder.key)).toBe(false);
  });

  it("leaves the stopped desktop in place when the turn is called off during the reclaim", async () => {
    let current = true;
    const { perBot, seen, removed } = room(() => { if (seen.length > 1) current = false; });

    expect(await perBot.problem("docker", () => current)).toMatch(/limit is 1/);
    expect(seen.map(({ step }) => step)).not.toContain("remove");
    expect(removed).not.toHaveBeenCalled();
  });

  it("leaves the stopped desktop in place when a hold lands before the removal", async () => {
    const { perBot, holds, seen, removed } = room(() => { if (seen.length > 1) holds.add(holder.key); });

    expect(await perBot.problem("docker", () => true)).toMatch(/limit is 1/);
    expect(seen.map(({ step }) => step)).not.toContain("remove");
    expect(removed).not.toHaveBeenCalled();
  });

  it("does not count a desktop as removed when the remove action calls itself off after its own status read", async () => {
    let current = true;
    const { perBot, removed } = room();
    let passed: (() => boolean) | undefined;
    vi.mocked(container.containerComputerAction).mockImplementation(async (action, _runner, _platform, _target, _resources, proceed = () => true) => {
      if (action === "remove") passed = proceed;
      current = false;
      if (!proceed()) throw new Error(`The Local VM ${action} was called off`);
      return { ...stopped, container: "missing" };
    });

    expect(await perBot.problem("docker", () => current)).toMatch(/limit is 1/);
    expect(passed).toBeTypeOf("function");
    expect(removed).not.toHaveBeenCalled();
  });

  it("removes nothing for a turn already called off", async () => {
    const { perBot, seen } = room();

    expect(await perBot.problem("docker", () => false)).toMatch(/limit is 1/);
    expect(seen.map(({ step }) => step)).not.toContain("remove");
  });

  it("removes a running desktop idle long enough while it stays reserved, and stops tracking its idle time", async () => {
    const { perBot, lifecycleBusy, seen, removed } = room(() => {}, running);

    expect(await perBot.problem("docker", () => true)).toBeNull();
    expect(seen.slice(1)).toEqual([{ step: "status", reserved: true }, { step: "remove", reserved: true }]);
    expect(removed).toHaveBeenCalledWith(holder);
    expect(lifecycleBusy.has(holder.key)).toBe(false);
  });

  it("leaves a running desktop in place when it was active too recently", async () => {
    const { perBot, activity, seen, removed } = room(() => {}, running);
    activity.set(holder.key, Date.now());

    expect(await perBot.problem("docker", () => true)).toMatch(/limit is 1/);
    expect(seen.map(({ step }) => step)).not.toContain("remove");
    expect(removed).not.toHaveBeenCalled();
  });

  it("leaves a running desktop in place when it sees activity after the reservation's status read", async () => {
    const { perBot, activity, seen, removed } = room(() => { if (seen.length > 1) activity.set(holder.key, Date.now()); }, running);

    expect(await perBot.problem("docker", () => true)).toMatch(/limit is 1/);
    expect(seen.map(({ step }) => step)).not.toContain("remove");
    expect(removed).not.toHaveBeenCalled();
  });

  it("calls the removal off when the running desktop sees activity once the remove action has read its status", async () => {
    const { perBot, activity, removed } = room(() => {}, running);
    vi.mocked(container.containerComputerAction).mockImplementation(async (action, _runner, _platform, _target, _resources, proceed = () => true) => {
      activity.set(holder.key, Date.now());
      if (!proceed()) throw new Error(`The Local VM ${action} was called off`);
      return { ...stopped, container: "missing" };
    });

    expect(await perBot.problem("docker", () => true)).toMatch(/limit is 1/);
    expect(removed).not.toHaveBeenCalled();
  });

  it.each([
    ["unmanaged", { ...running, managed: false }],
    ["gone", { ...running, container: "missing" }],
  ] as const)("leaves the desktop in place when the reservation's own status read finds it %s", async (_case, reread) => {
    const { perBot, removed } = room(() => {}, running);
    let reads = 0;
    vi.mocked(container.containerComputerStatus).mockImplementation(async (_runner, _platform, target) =>
      target?.key === holder.key && ++reads > 1 ? reread as ContainerComputerStatus : running);

    expect(await perBot.problem("docker", () => true)).toMatch(/limit is 1/);
    expect(reads).toBe(2);
    expect(vi.mocked(container.containerComputerAction)).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
  });
});
