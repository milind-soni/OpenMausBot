import { describe, expect, it } from "vitest";

import { laterBotText, liveToolLabel, steerCaption } from "./steer-caption";
import type { Message } from "@/state/store";

const line = (id: string, role: Message["role"], text: string, extra: Partial<Message> = {}): Message => ({
  id, role, kind: "text", text, at: 1, ...extra,
});

describe("steerCaption", () => {
  it("says nothing for an ordinary send", () => {
    expect(steerCaption({ busy: true, continued: false, liveTool: "Bash" })).toBeNull();
  });

  it("keeps an unconfirmed steer unconfirmed", () => {
    expect(steerCaption({ steered: true, steerUnconfirmed: true, busy: true, continued: false, liveTool: "Bash" }))
      .toBe("Delivery unconfirmed. Check the result before sending this again.");
  });

  it("names the running step while the bot is still in it", () => {
    expect(steerCaption({ steered: true, busy: true, continued: false, liveTool: "Running a command" }))
      .toBe("Waiting for Running a command to finish");
  });

  it("says the line is waiting when the bot is busy and no step name is known", () => {
    expect(steerCaption({ steered: true, busy: true, continued: false, liveTool: null }))
      .toBe("Waiting for the current step to finish");
  });

  it("falls back to sent mid-turn once the bot has continued or the turn is over", () => {
    expect(steerCaption({ steered: true, busy: true, continued: true, liveTool: "Bash" })).toBe("sent mid-turn");
    expect(steerCaption({ steered: true, busy: false, continued: false, liveTool: "Bash" })).toBe("sent mid-turn");
  });
});

describe("liveToolLabel", () => {
  it("reads the live step and ignores thinking or a reply", () => {
    expect(liveToolLabel({ activity: "command", target: "sleep 30" })).toBe("Running sleep 30");
    expect(liveToolLabel({ activity: "thinking" })).toBeNull();
    expect(liveToolLabel({ activity: "reply" })).toBeNull();
    expect(liveToolLabel(null)).toBeNull();
  });
});

describe("laterBotText", () => {
  it("is true only when a bot line follows this message", () => {
    const messages = [line("u", "user", "wait", { steered: true }), line("b", "bot", "still working")];
    expect(laterBotText(messages, "u")).toBe(true);
    expect(laterBotText(messages.slice(0, 1), "u")).toBe(false);
  });
});
