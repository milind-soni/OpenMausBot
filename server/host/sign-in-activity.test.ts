import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { activityAfterSignInBlock } from "./sign-in-activity.ts";

describe("activityAfterSignInBlock", () => {
  it("keeps a signed-out person turn visibly waiting, not idle", () => {
    expect(activityAfterSignInBlock(true)).toBe("waiting-on-you");
  });

  it("leaves other failures as idle", () => {
    expect(activityAfterSignInBlock(false)).toBe("idle");
  });

  it("is no wait of someone who can't sign the AI in", () => {
    expect(activityAfterSignInBlock(true, false)).toBe("idle");
  });
});

describe("settled sign-in waiting activity", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("shows waiting-on-you without holding the execution slot (sign-in resume needs the thread free)", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot();
    const threadId = store.createTask(bot.id, "Work", false)!.threadId;
    const activity = activityAfterSignInBlock(true);
    store.setTaskActivity(bot.id, threadId, activity, activity === "waiting-on-you");
    expect(store.taskByThread(bot.id, threadId)).toMatchObject({ activity: "waiting-on-you", busy: false });
  });
});
