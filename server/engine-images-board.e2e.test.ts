import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { ENGINE_IMAGE_DROPPED } from "./engine-images.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("keeps a Team Board dispatch outside person work when it delegates artwork to a room", async () => {
  const fx = await launchCloudSendFixture({
    onePasswordToken: `ops_fake-board-images-${randomBytes(8).toString("hex")}`,
    team: {
      id: "team-board-images", name: "Artwork", alone: true, env: { OMB_BOARD_TIME_SCALE: "0.05" },
      engine: 'process.env.FAKE_CLAUDE_ROOM_PLAN = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/room-plan.json";',
    },
  });
  const team = fx.team!;
  try {
    const dataDir = join(team.home, ".openmausbot");
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const fakeCodex = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
    chmodSync(fakeCodex, 0o755);
    config.imageGen = { maxPerTurn: 1 };
    config.instances.codex = {
      driver: "codex", config: { cli: fakeCodex, fullAuto: true }, environment: {
        FAKE_CODEX_MODE: "image", FAKE_CODEX_IMAGE_COUNT: "2",
        FAKE_CODEX_DUMP: join(dataDir, "codex-images.json"), FAKE_CODEX_DUMP_TURNS_ONLY: "1",
      },
    };
    writeFileSync(configPath, JSON.stringify(config));
    await team.relaunch();
    const owner = (await team.pair({ email: "olive@artwork.test", role: "owner" })).token!;
    const api = async (method: string, path: string, body?: unknown) => {
      const result = await team.as(owner, method, path, body);
      expect(result.status, JSON.stringify(result.body)).toBeLessThan(300);
      return result.body;
    };
    const director = (await api("POST", "/api/bots", { name: "Director", visibility: "everyone" })).bot;
    const artist = (await api("POST", "/api/bots", {
      name: "Artist", visibility: "everyone", modelSelection: { instanceId: "codex", model: "gpt-fake-default" },
    })).bot;
    const room = (await api("POST", "/api/groups", {
      name: "Artwork", memberIds: [director.id, artist.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: director.id } },
    })).group;
    writeFileSync(join(team.home, "room-plan.json"), JSON.stringify({
      [director.id]: {
        steps: [
          { arguments: { group_id: room.id, bot_ids: [artist.id], message: "Draw a mouse for this board item." } },
          { tool: "board_update", arguments: { move: "done", text: "Artwork assigned." } },
        ],
        reply: "Assigned the artwork.", resumeReply: "Artwork checked.",
      },
    }));
    const item = (await api("POST", "/api/board/items", {
      groupId: room.id, title: "Mouse artwork", text: "Have Artist draw a mouse.", forBotId: director.id,
    })).item;
    const assignments = () => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map((row) => JSON.parse(row.json)); }
      finally { db.close(); }
    };
    await expect.poll(() => assignments().find((row) => row.parentId && row.assignee.botId === artist.id)?.status,
      { timeout: 30_000 }).toBe("completed");
    const work = assignments().find((row) => row.parentId && row.assignee.botId === artist.id);
    const root = assignments().find((row) => row.id === work.rootId);
    expect(work).toMatchObject({ assignee: { destination: { kind: "room_thread", threadId: item.threadId } } });
    expect(root.assignee.destination.threadId).toBe(item.threadId);
    const source = (await api("GET", `/api/threads/${item.threadId}/messages?limit=100`)).messages as any[];
    const brief = source.find((line) => line.role === "user" && line.sender?.name === "Handoff");
    expect(brief).toMatchObject({ role: "user", sender: { name: "Handoff" } });
    expect(brief.sender.id).toBeUndefined();
    const launch = JSON.parse(readFileSync(join(dataDir, "codex-images.json"), "utf8")) as { argv: string[] };
    const messages = (await api("GET", `/api/threads/${item.threadId}/messages?limit=100`)).messages as any[];
    expect.soft(root.origin.kind).toBe("outside");
    expect.soft(launch.argv).toContain("features.image_generation=false");
    expect.soft(messages.flatMap((message) => message.attachments ?? []).filter((attachment) => attachment.kind === "image")).toHaveLength(0);
    expect.soft(messages.some((message) => message.tool?.name === ENGINE_IMAGE_DROPPED.notPerson)).toBe(true);
  } finally {
    await fx.close();
  }
}, hostTimeout(120_000));
