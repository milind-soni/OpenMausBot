import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { REGISTRY_FILES } from "./testing/registry.ts";
import { perBotLocalVmTarget } from "./container-computer.ts";
import { Store } from "./store.ts";
import { recoverDesktopDeletions } from "./local-vm-cleanup.ts";

const open = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function fixture() {
  const store = open();
  store.createBot({ name: "Keep" });
  const bot = store.createBot({ name: "Remove" });
  const { workspaceDir } = perBotLocalVmTarget(bot.id);
  mkdirSync(workspaceDir, { recursive: true });
  const file = join(workspaceDir, "example");
  writeFileSync(file, "private");
  return { store, bot, workspaceDir, file, remove: () => store.deleteBot(bot.id, undefined, true) };
}

it("recovers a committed bot deletion interrupted before private desktop removal", () => {
  const { bot, file, remove } = fixture();
  expect(remove()).toBe(true);
  expect(existsSync(file)).toBe(true);
  expect(open().bots.some(b => b.id === bot.id)).toBe(false);
  expect(existsSync(file)).toBe(false);
  expect(open().bots).toHaveLength(1);
});

it("keeps a live desktop after the registry write failed", () => {
  const { store, bot, file, remove } = fixture();
  const fail = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect(remove).toThrow("disk full");
  fail.mockRestore();
  expect(open().bot(bot.id)).toBeTruthy();
  expect(existsSync(file)).toBe(true);
});

it("does not erase a replacement directory at the same path", () => {
  const { file, workspaceDir, remove } = fixture();
  remove();
  renameSync(workspaceDir, workspaceDir + "-old");
  mkdirSync(workspaceDir);
  writeFileSync(file, "replacement");
  open();
  expect(existsSync(file)).toBe(true);
});

it("preserves the workspace of a restored bot", () => {
  const { bot, file, remove } = fixture();
  remove();
  recoverDesktopDeletions([bot]);
  open();
  expect(existsSync(file)).toBe(true);
});

it("recovers if the process stopped between the registry write and journal promotion", () => {
  const { bot, file, remove } = fixture();
  remove();
  const base = join(DATA_DIR, "vm-homes", perBotLocalVmTarget(bot.id).label);
  renameSync(base + ".cleanup-committed", base + ".cleanup-pending");
  const next = open();
  expect(next.bots[0]).not.toHaveProperty("desktopCleanupToken");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(base + ".cleanup-committed")).toBe(false);
});

it("does not treat an empty roster or a pending record alone as deletion proof", () => {
  const { bot, file, remove } = fixture();
  remove();
  recoverDesktopDeletions([]);
  expect(existsSync(file)).toBe(true);
  const base = join(DATA_DIR, "vm-homes", perBotLocalVmTarget(bot.id).label);
  renameSync(base + ".cleanup-committed", base + ".cleanup-pending");
  recoverDesktopDeletions([{ id: "another" }]);
  expect(existsSync(file)).toBe(true);
});

it.skipIf(process.platform === "win32")("removes a link in the old home without touching the host folder", () => {
  const { workspaceDir, remove } = fixture();
  const host = join(DATA_DIR, "host");
  mkdirSync(host);
  writeFileSync(join(host, "notes"), "keep");
  symlinkSync(host, join(workspaceDir, "shared"));
  remove();
  open();
  expect(existsSync(workspaceDir)).toBe(false);
  expect(existsSync(join(host, "notes"))).toBe(true);
});

it("leaves a committed desktop alone when the registry cannot be read", () => {
  const { file, remove } = fixture();
  remove();
  const registry = join(DATA_DIR, REGISTRY_FILES.bots);
  renameSync(registry, registry + ".saved");
  try {
    try { expect(open().bots).toHaveLength(0); } catch (error) {
      expect(error).toMatchObject({ reason: "records_unreadable" });
    }
    expect(existsSync(file)).toBe(true);
  } finally {
    renameSync(registry + ".saved", registry);
  }
  open();
  expect(existsSync(file)).toBe(false);
});

it.each([false, true])("retains pending proof across roster saves (restart before save: %s)", (restart) => {
  const { store, bot, file, remove } = fixture();
  const blocked = join(DATA_DIR, "vm-homes", perBotLocalVmTarget(bot.id).label + ".cleanup-committed");
  mkdirSync(blocked);
  remove();
  const current = restart ? open() : store;
  current.createBot({ name: "Another" });
  expect(current.bots.every(b => !("desktopCleanupToken" in b))).toBe(true);
  rmSync(blocked, { recursive: true });
  expect(existsSync(file)).toBe(true);
  expect(open().bots.some(b => b.id === bot.id)).toBe(false);
  expect(existsSync(file)).toBe(false);
});

it("resumes narrowed saves only after the last pending desktop is removed", () => {
  const { store, bot } = fixture();
  const other = store.createBot({ name: "Other" });
  const targets = [bot, other].map(({ id }) => ({ id, ...perBotLocalVmTarget(id) }));
  for (const target of targets) {
    mkdirSync(target.workspaceDir, { recursive: true });
    mkdirSync(join(DATA_DIR, "vm-homes", target.label + ".cleanup-committed"));
    store.deleteBot(target.id, undefined, true);
  }
  const writes = vi.spyOn(store["registry"], "writeBots");
  for (const [i, target] of targets.entries()) {
    rmSync(target.workspaceDir, { recursive: true });
    rmSync(join(DATA_DIR, "vm-homes", target.label + ".cleanup-committed"), { recursive: true });
    store.desktopRemoved(target.label);
    store["saveBots"]();
    const [bots, current] = writes.mock.calls.at(-1)!;
    expect(current).toBe(i === 1);
    if (!i) expect(bots[0]).toHaveProperty("desktopCleanupToken", [expect.any(String)]);
    else expect(bots).toBe(store.bots);
  }
});
