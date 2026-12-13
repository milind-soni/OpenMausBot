import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps the pinned message out of the strip above both transcripts", () => {
  for (const file of ["ChatView.tsx", "GroupView.tsx"]) {
    const text = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    expect(text, file).not.toContain("chat.pinnedJump");
  }
  expect(readFileSync(new URL("./RoomHeader.tsx", import.meta.url), "utf8")).toContain("<PinnedMessagesMenu");
  // The computer button is built once as `computerButton` and placed in the header right after the pinned menu.
  const chat = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");
  expect(chat).toMatch(/const computerButton = [^\n]*<button\s+data-tour="computer"/);
  expect(chat).toMatch(/<PinnedMessagesMenu[\s\S]{0,600}\{!simpleDesktop && computerButton\}/);
});
