import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture } from "../../scripts/testing/cloud-send-fixture.ts";
import { TEAM_SLACK_REPORT_PATH, teamSlackSignature, type TeamSlackReport } from "../team-slack.ts";
import { hostTimeout } from "./host-timeout.ts";

export const label = "Microsoft Teams (MausBot Cloud)";
export const messages = "/api/slack/team/messages";
export const ask = (scope: "personal" | "channel", text: string, bot: { id: string } | { name: string } | { default: true } = { default: true }) => ({
  v: 2, id: randomUUID(), audience: scope === "personal" ? "member" : "team", bot, conversationId: null, text, platform: "msteams", msteams: { scope },
});

export async function launchTeamsCloud(kind: "team" | "personal") {
  let fx: CloudSendFixture;
  const reports: (TeamSlackReport & { v: number })[] = [];
  const nonces = new Set<string>();
  const admin = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== TEAM_SLACK_REPORT_PATH) return res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const machine = fx.team?.machineId ?? fx.cloudMachineId, secret = fx.team?.secret ?? fx.secret;
    const timestamp = String(req.headers["x-omb-cloud-timestamp"]), nonce = String(req.headers["x-omb-cloud-nonce"]);
    if (req.headers["x-omb-cloud-machine"] !== machine || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
        !/^[\w-]{16,128}$/.test(nonce) || nonces.has(nonce) || req.headers["x-omb-cloud-signature"] !== `v1=${teamSlackSignature(secret, machine, timestamp, nonce, raw)}`)
      return res.writeHead(401).end();
    nonces.add(nonce);
    reports.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  await new Promise<void>((resolve) => admin.listen(0, "127.0.0.1", resolve));
  const env = { OMB_BOT_BOX: "0", FIXTURE_ADMIN_STAND_IN: `http://127.0.0.1:${(admin.address() as AddressInfo).port}` };
  const engine = 'process.env.FAKE_CLAUDE_MARKER_REPLIES = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/markers.json";';
  async function close() {
    try { await fx?.close(); } finally { await new Promise<void>((resolve) => admin.close(() => resolve())); }
  }
  let home: string;
  try {
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fixture-${randomBytes(8).toString("hex")}`,
      ...(kind === "team" ? { team: { id: "team-acme-chat", name: "Acme", engine, env } } : { cloudEngine: engine, cloudEnv: env }) });
    home = fx.team?.home ?? join(fx.root, "cloud");
    writeFileSync(join(home, "markers.json"), JSON.stringify({ "Friday plans?": "Ship on Friday.", "Any news?": "All clear.", "Private notes": "Noted." }));
  } catch (error) { await close(); throw error; }
  return {
    fx, data: (name: string) => join(home, ".openmausbot", name),
    async finished(id: string) {
      const forId = () => reports.filter((item) => item.id === id);
      await expect.poll(() => forId().at(-1)?.status, { timeout: hostTimeout(60_000), interval: 100 }).toBe("completed");
      expect(forId().map((item) => [item.v, item.status])).toEqual([[1, "running"], [1, "completed"]]);
      return forId().at(-1)!;
    },
    close,
  };
}
