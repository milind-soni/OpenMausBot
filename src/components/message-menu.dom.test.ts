// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard";
import type { MessageMenuItem } from "./MessageActions";

const download = vi.hoisted(() => vi.fn());
vi.mock("@/lib/export-transcript", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/export-transcript")>(),
  downloadMarkdownTranscript: download,
}));

const { useBotMessageMenu } = await import("./message-menu");
const { formatReplyMarkdown, replyFilename } = await import("@/lib/export-transcript");

type MenuArgs = Parameters<typeof useBotMessageMenu>[0];
const at = new Date(2026, 8, 8, 14, 5).getTime();
const base: MenuArgs = {
  text: "Here is the plan.",
  messageId: "m1",
  tts: undefined,
  localVoice: false,
  canSpeak: false,
  viewRaw: false,
  onToggleRaw() {},
  reply: { author: "Coder", at },
};

describe("Download as .md on a bot's reply", () => {
  let root: Root, host: HTMLElement, items: MessageMenuItem[] = [];
  const menuFor = (args: Partial<MenuArgs>) => {
    function Probe() {
      items = useBotMessageMenu({ ...base, ...args });
      return null;
    }
    flushSync(() => root.render(createElement(Probe)));
    return items;
  };
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    download.mockClear();
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  it("offers teaching to an eligible editor even without the Advanced share menu",()=>{
    const onTeach=vi.fn();
    const item=menuFor({onTeach,reply:undefined}).find(entry=>entry.key==="teach");
    expect(item?.label).toBe("Teach this");
    expect(onTeach).not.toHaveBeenCalled();
    item!.onSelect();
    expect(onTeach).toHaveBeenCalledOnce();
    expect(menuFor({}).some(entry=>entry.key==="teach")).toBe(false);
  });

  it("saves only that reply, named after its sender and time", () => {
    const item = menuFor({}).find((entry) => entry.key === "download");
    expect(item?.label).toBe("Download as .md");
    item!.onSelect();
    expect(download).toHaveBeenCalledWith(
      replyFilename("Coder", at),
      formatReplyMarkdown({ text: "Here is the plan.", author: "Coder", at }),
    );
  });

  it("downloads sanitized reply text with leading code indentation intact", () => {
    const raw = "<SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>\n\n    if ready:\n        run()\n";
    const item = menuFor({
      text: stripLeakedSystemHarnessMessages(raw),
      reply: { author: "Coder", at, text: stripLeakedSystemHarnessMessages(raw, { preserveIndentation: true }) },
    }).find((entry) => entry.key === "download");
    item!.onSelect();
    expect(download).toHaveBeenCalledTimes(1);
    const [filename, markdown] = download.mock.calls[0] as [string, string];
    expect(filename).toBe(replyFilename("Coder", at));
    expect(markdown).not.toContain("<SYSTEM_MESSAGE>");
    expect(fromMarkdown(markdown).children.at(-1)).toMatchObject({ type: "code", value: "if ready:\n    run()" });
  });

  it("is not offered without a sender, for an empty reply, or while the reply streams", () => {
    const keys = (args: Partial<MenuArgs>) => menuFor(args).map((entry) => entry.key);
    expect(keys({})).toContain("share-result");
    for (const fields of [{ reply: undefined }, { text: "  " }, { messageId: "live:turn-1" }]) {
      expect(keys(fields)).not.toContain("share-result");
    }
    expect(keys({ reply: undefined })).not.toContain("download");
    expect(keys({ text: "  \n" })).not.toContain("download");
    expect(keys({ messageId: "live:turn-1" })).not.toContain("download");
  });
});
