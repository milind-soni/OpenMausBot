import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { flushDecisionLog, readDecisions } from "../decision-log.ts";
import type { BotRecord } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPhoneHost } from "./host.ts";
import { PhoneJobs } from "./jobs.ts";
import { PhoneRegistry } from "./registry.ts";
import { DEVICE_TOOLS_ENV } from "./tools.ts";

const TURN = { botId: "helper", threadId: "thread-1", generation: "gen-1" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function fixture(bot: BotRecord, capabilities: Record<string, string> | null) {
  const dir = mkdtempSync(join(tmpdir(), "phone-host-listing-"));
  const registry = new PhoneRegistry(join(dir, "phones.json"));
  const jobs = new PhoneJobs();
  cleanups.push(async () => { jobs.close(); await flushDecisionLog(dir); await removeTempDir(dir); });
  if (capabilities) {
    registry.register("session:phone-1", "owner", {
      installId: "install-0001", name: "Fixture phone", platform: "ios", appVersion: "1.0.0", timeZone: "UTC", capabilities,
    });
  }
  const host = createPhoneHost({
    registry, jobs, desktopLocation: async () => null, dataDir: dir, bot: () => bot, turnOwner: () => "owner", owner: () => "owner",
    inRoom: () => false, appendMessage: () => {}, active: () => true,
  });
  return { host, dir };
}

async function listedNames(host: ReturnType<typeof createPhoneHost>) {
  const listed = await host.handle({ method: "tools/list" }, TURN, () => {});
  return "tools" in listed ? listed.tools.map(({ name }) => name) : [];
}

describe("the device mount names the tools its server lists", () => {
  it.each([
    ["a desktop with no phone", { phoneApps: { location: "read" } }, null],
    ["a phone allowing the calendar", { phoneApps: { calendar: "write" } }, { calendar: "full" }],
    ["a phone allowing more than the bot may use", { phoneApps: { calendar: "read", location: "read" } }, { calendar: "full", contacts: "full" }],
  ])("for %s", async (_name, grants, capabilities) => {
    const bot = { id: "helper", name: "Helper", ...grants } as BotRecord;
    const { host, dir } = fixture(bot, capabilities);
    const mount = host.integration(bot, "owner", () => "token", "http://127.0.0.1:8799");
    expect(mount!.env[DEVICE_TOOLS_ENV]!.split(",")).toEqual(await listedNames(host));
    await flushDecisionLog(dir);
    expect(await readDecisions(dir, 100)).toHaveLength(0);
  });
});
