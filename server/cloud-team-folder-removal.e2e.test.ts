import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { personKey } from "./person-key.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("revokes access but requires a leave retry when neither folder deletion nor its marker can persist", async () => {
  const fx = await launchCloudSendFixture({
    onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`,
    env: { OMB_BUG_REPORT_URL: "http://127.0.0.1:9/devs-sink" },
    team: { id: "team-acme-1", name: "Acme", noAi: true, alone: true },
  });
  try {
    const team = fx.team!;
    const member = { email: "retry@acme.test", role: "member" as const };
    const token = (await team.pair(member)).token!;
    const path = join(team.home, ".openmausbot", "automation-folders-" + personKey({ id: "", email: member.email }) + ".json");
    const marker = path + ".remove";
    const leave = () => team.signed("POST", "/api/cloud/team/member-left", { email: member.email });
    mkdirSync(path);
    mkdirSync(marker);
    expect((await leave()).status).toBeGreaterThanOrEqual(500);
    expect((await team.as(token, "GET", "/api/auth/session")).status).toBe(401);

    rmSync(path, { recursive: true });
    rmSync(marker, { recursive: true });
    writeFileSync(path, JSON.stringify({ "schedule:a": "Old" }));
    await team.relaunch();
    expect(existsSync(path)).toBe(true);
    expect((await leave()).status).toBe(200);
    expect(existsSync(path)).toBe(false);
  } finally {
    await fx.close();
  }
}, hostTimeout(180_000));
