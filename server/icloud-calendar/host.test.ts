import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { flushDecisionLog } from "../decision-log.ts";
import { parseHarnessMcpKind } from "../harness-mcp-request.ts";
import { createICloudCalendarHost, ICLOUD_CALENDAR_INTERNAL_MCP_PATH, iCloudCalendarAllowedFor, type ICloudCalendarBot } from "./host.ts";
import { createICloudCalendarService } from "./service.ts";
import { close, fakeServer, icloud, LOGIN, local } from "./testing/fake-caldav.ts";

const dirs: string[] = [];
afterEach(async () => {
  // A tools/call logs its decision in the folder on a queued write (server/decision-log.ts): let it land before removing it.
  for (const dir of dirs.splice(0)) {
    await flushDecisionLog(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function setup(bot: ICloudCalendarBot | null, origin = "http://127.0.0.1:9", appAllowed?: () => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "icloud-calendar-host-"));
  dirs.push(dir);
  const service = createICloudCalendarService({ dataDir: dir, caldav: local(origin) });
  const host = createICloudCalendarHost({ service, dataDir: dir, bot: () => bot, ...(appAllowed ? { appAllowed } : {}) });
  return { service, host };
}

const BOT: ICloudCalendarBot = { id: "b1", name: "Helper", composio: true };
const capability = { botId: "b1", threadId: "t1" };
const active = () => {};

describe("iCloud Calendar host", () => {
  it("is reached at the path the harness proxy asks for", () => {
    expect(parseHarnessMcpKind("icloudcalendar")).toBe("icloudcalendar");
    expect(ICLOUD_CALENDAR_INTERNAL_MCP_PATH).toBe("/api/internal/icloudcalendar/mcp");
  });

  it("mounts only once connected, and only for a bot allowed connected apps", async () => {
    const fake = await fakeServer(icloud(() => fake.origin, ""));
    try {
      const { service, host } = setup(BOT, fake.origin);
      expect(host.available()).toBe(false);
      expect(host.integration(BOT, () => "token", "http://127.0.0.1:1")).toBeNull();
      expect(host.prompt(BOT)).toContain("connect it in Apps (iCloud Calendar)");
      await service.connect(LOGIN);
      expect(host.available()).toBe(true);
      const spec = host.integration(BOT, () => "token", "http://127.0.0.1:1");
      expect(spec?.args.at(-1)).toBe("icloudcalendar");
      expect(spec?.env.OMB_MCP_TOKEN_ICLOUDCALENDAR).toBe("token");
      expect(host.prompt(BOT)).toContain(LOGIN.appleId);
      expect(host.integration({ ...BOT, composio: false }, () => "token", "http://127.0.0.1:1")).toBeNull();
      expect(iCloudCalendarAllowedFor({ composio: false })).toBe(false);
    } finally {
      await close(fake.server);
    }
  });

  it("lists only the tools the live bot may run, and refuses a call for a bot that is gone", async () => {
    const { host } = setup(BOT);
    const listed = await host.handle({ method: "tools/list" }, capability, active);
    expect("tools" in listed && listed.tools.map((tool) => tool.name)).toEqual(["ICLOUDCALENDAR_LIST_CALENDARS", "ICLOUDCALENDAR_LIST_EVENTS", "ICLOUDCALENDAR_CREATE_EVENT", "ICLOUDCALENDAR_UPDATE_EVENT"]);
    const narrowed = setup({ ...BOT, connectorTools: { icloudcalendar: { tools: ["ICLOUDCALENDAR_LIST_CALENDARS"] } } }).host;
    const few = await narrowed.handle({ method: "tools/list" }, capability, active);
    expect("tools" in few && few.tools.map((tool) => tool.name)).toEqual(["ICLOUDCALENDAR_LIST_CALENDARS"]);
    const gone = setup(null).host;
    const refused = await gone.handle({ method: "tools/call", params: { name: "ICLOUDCALENDAR_LIST_CALENDARS", arguments: {} } }, capability, active);
    expect("isError" in refused && refused.isError).toBe(true);
  });

  it("gives only the reads to work from the person's other place, and answers a write with why not", async () => {
    const { host } = setup(BOT);
    const listed = await host.handle({ method: "tools/list" }, capability, active, undefined, "Read only here.");
    expect("tools" in listed && listed.tools.map((tool) => tool.name)).toEqual(["ICLOUDCALENDAR_LIST_CALENDARS", "ICLOUDCALENDAR_LIST_EVENTS"]);
    const refused = await host.handle({ method: "tools/call", params: { name: "ICLOUDCALENDAR_CREATE_EVENT", arguments: { calendar_id: "/1234/calendars/home/", title: "x", start: "2026-12-15" } } }, capability, active, undefined, "Read only here.");
    expect(refused).toEqual({ content: [{ type: "text", text: "Read only here." }], isError: true });
  });

  it("stops a turn that already has the tools once the organisation turns the app off", async () => {
    let allowed = true;
    const { host } = setup(BOT, undefined, () => allowed);
    allowed = false;
    const listed = await host.handle({ method: "tools/list" }, capability, active);
    expect("tools" in listed && listed.tools).toEqual([]);
    const refused = await host.handle({ method: "tools/call", params: { name: "ICLOUDCALENDAR_LIST_CALENDARS", arguments: {} } }, capability, active);
    expect("isError" in refused && refused.isError).toBe(true);
    expect("content" in refused && refused.content[0]!.text).toContain("organisation");
  });
});
