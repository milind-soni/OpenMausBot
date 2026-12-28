import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8").replace(/\r\n/g, "\n");

describe("your-data retention docs", () => {
  it("says how long chats, uploads, extracted text and backups are kept", () => {
    const page = read("apps/docs/content/docs/troubleshooting/your-data.mdx");
    expect(page).toContain("## How long data is kept");
    expect(page).toContain("stay until you delete them");
    expect(page).toContain("Deleting a conversation removes its messages");
    expect(page).toContain("unless another conversation, a bot’s picture, or a routine still uses it");
    expect(page).toContain("does not keep a separate copy of text it read from a file");
    expect(page).toContain("Files the bot made for you stay");
    expect(page).toContain("A backup you made keeps a copy until you delete that file");
    expect(page).toContain("kept for as many days as the plan card says");
  });
});
