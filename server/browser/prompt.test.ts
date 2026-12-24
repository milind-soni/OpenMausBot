import { describe, expect, it } from "vitest";

import { SIGN_IN_PROMPT } from "../system-prompt.ts";
import { HOLD_READ_TOOLS, readsDuringHold } from "./dispatch.ts";
import { CHROME_BROWSER_SYSTEM_PROMPT, MAUSBOT_BROWSER_SYSTEM_PROMPT } from "./prompt.ts";
import { TOOL_LIST } from "./tools.ts";

describe("what the bot is told about a person's hold", () => {
  it("names exactly the tools that still work, in the forms that do", () => {
    const hold = CHROME_BROWSER_SYSTEM_PROMPT.slice(CHROME_BROWSER_SYSTEM_PROMPT.indexOf("While a person controls your browser"));
    const named = new Set(TOOL_LIST.map((tool) => tool.name).filter((name) => hold.includes(name)));
    expect([...named].sort()).toEqual([...HOLD_READ_TOOLS].sort());
    expect(readsDuringHold({ name: "agent_browser_screenshot", input: { fullPage: true } } as never)).toBe(false);
    expect(readsDuringHold({ name: "agent_browser_read", input: { url: "https://example.com" } } as never)).toBe(false);
    expect(readsDuringHold({ name: "agent_browser_tabs", input: { action: "switch" } } as never)).toBe(false);
  });
});

describe("what the bot is told about one-time codes in the person's Chrome", () => {
  it("says after the sign-in rules that the bot can't type a code there, even one from the person's inbox", () => {
    const [, after = ""] = MAUSBOT_BROWSER_SYSTEM_PROMPT.split(SIGN_IN_PROMPT);
    expect(after).toContain("you can't type a one-time code yourself, even one you read in their email or messages");
    expect(after).toContain("call request_sign_in so the person enters it");
  });
});
