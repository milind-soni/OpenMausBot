import { describe, expect, it } from "vitest";

import { BOT_INBOX_KEY_PLACEHOLDER, botInboxAddress, botInboxCurl, botInboxEndpoint } from "./bot-inbox.ts";

describe("bot inbox address and command", () => {
  it("keeps one local address per bot, independent of threads", () => {
    expect(botInboxAddress("b1")).toBe("inbox:b1");
    expect(botInboxEndpoint("https://bots.example.test/", "b1")).toBe("https://bots.example.test/hooks/bot-inbox/b1/messages");
  });

  it("prints a runnable curl with the placeholder key by default", () => {
    const command = botInboxCurl(botInboxEndpoint("https://bots.example.test", "b1"));
    expect(command).toContain(`Bearer ${BOT_INBOX_KEY_PLACEHOLDER}`);
    expect(command).toContain('{"sender":"advisor","message":"Check the draft when you can."}');
  });
});
