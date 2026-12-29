import { describe, expect, it } from "vitest";

import { dialogAnswerText } from "./dispatch.ts";

describe("a dialog's answer, as the agent reads it", () => {
  it("keeps the sentence the tool always answered with", () => {
    expect(dialogAnswerText(true, { type: "confirm", url: "" })).toBe("Accepted the confirm dialog.");
    expect(dialogAnswerText(false, { type: "beforeunload", url: "" })).toBe("Dismissed the beforeunload dialog.");
  });

  it("names the page the dialog was raised by, with a sensitive query parameter redacted", () => {
    expect(dialogAnswerText(true, { type: "alert", url: "https://example.test/form?token=secret#x" })).toBe(
      "Accepted the alert dialog. It was raised by https://example.test/form?token=….",
    );
  });

  it("leaves out an address it cannot read rather than show it unredacted", () => {
    expect(dialogAnswerText(true, { type: "alert", url: "not a url?token=secret" })).toBe("Accepted the alert dialog.");
  });

  it("names an embedded frame's own address, since a page can hold several", () => {
    expect(dialogAnswerText(false, { type: "prompt", url: "https://pay.example.test/embed" })).toBe(
      "Dismissed the prompt dialog. It was raised by https://pay.example.test/embed.",
    );
  });
});
