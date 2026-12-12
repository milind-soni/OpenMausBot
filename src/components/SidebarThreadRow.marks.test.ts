import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { SidebarThreadRow } from "./SidebarThreadRow";

setLocale("en");

const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
  models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet 4.5" }, { id: "opus", label: "Opus 4.1" }] },
} as InstanceInfo;
const botModel = { instanceId: "claude", model: "sonnet" };
type Props = ComponentProps<typeof SidebarThreadRow>;
const render = (task: Props["task"], extra: Partial<Props> = {}) => renderToStaticMarkup(createElement(SidebarThreadRow, {
  task, ownerId: "maus", current: false, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en",
  defaultModel: botModel, instances: [claude], ...extra,
}));

describe("a conversation row's quiet marks", () => {
  it("marks a conversation its bot closed with a check, said in words for screen readers", () => {
    const html = render({ threadId: "t", title: "Taxes", closedBy: { botId: "pm", name: "Parker", at: 9 } });
    expect(html.match(/data-thread-done/g)).toHaveLength(1);
    expect(html).toMatch(/data-thread-done=""[^>]*aria-label="Closed"|aria-label="Closed"[^>]*data-thread-done=""/);
    expect(render({ threadId: "t", title: "Taxes" })).not.toContain("data-thread-done");
  });

  it("lets a working or waiting conversation say that instead of the check", () => {
    expect(render({ threadId: "t", title: "Taxes", closedBy: { botId: "pm", name: "Parker", at: 9 }, activity: "waiting-on-you" })).not.toContain("data-thread-done");
  });

  it("shows a conversation's model only when it is not its bot's", () => {
    const other = render({ threadId: "t", title: "Taxes", modelSelection: { instanceId: "claude", model: "opus" } });
    expect(other.match(/data-thread-model/g)).toHaveLength(1);
    expect(other).toContain('aria-label="Model: Opus 4.1 (Claude)"');
    expect(render({ threadId: "t", title: "Taxes", modelSelection: botModel })).not.toContain("data-thread-model");
    expect(render({ threadId: "t", title: "Taxes", modelSelection: { instanceId: "claude", model: "" } })).not.toContain("data-thread-model");
    expect(render({ threadId: "t", title: "Taxes" })).not.toContain("data-thread-model");
  });

  it("leaves the bot panel's rows as they are", () => {
    const task = { threadId: "t", title: "Taxes", closedBy: { botId: "pm", name: "Parker", at: 9 }, modelSelection: { instanceId: "claude", model: "opus" } };
    const html = render(task, { panel: true });
    expect(html).not.toContain("data-thread-done");
    expect(html).not.toContain("data-thread-model");
  });
});
