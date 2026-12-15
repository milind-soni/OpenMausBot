import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { SkillBatchCardData, SkillBatchItemStatus } from "../../shared/skill-request";
import { StoreProvider } from "../state/store";
import { SkillBatchPreview } from "./SkillBatchPreview";

describe("SkillBatchPreview", () => {
  it("shows per-item outcomes and leaves actions only on pending items", () => {
    const statuses: SkillBatchItemStatus[] = ["applied", "rejected", "failed", "pending"];
    const batch: SkillBatchCardData = {
      version: 1, batchId: "batch", botId: "bot", threadId: "thread", decisionVersion: 1, createdAt: 1,
      items: statuses.map((status, index) => ({
        version: 1, requestId: `request-${index}`, botId: "bot", threadId: "thread", stagedId: `stage-${index}`,
        action: "create", name: `skill-${status}`, gist: "", source: "conversation", preview: `skill ${status}`,
        sha256: "a".repeat(64), warnings: [], createdAt: 1, status,
      })),
    };
    const html = renderToStaticMarkup(createElement(StoreProvider, null, createElement(SkillBatchPreview, { batch, threadId: "thread", interactive: true })));
    for (const label of ["Applied", "Declined", "Failed", "Waiting for your confirmation below"]) expect(html).toContain(label);
    expect(html.match(/>Decline</g)).toHaveLength(1);
    expect(html.match(/>Confirm</g)).toHaveLength(1);
    expect(html).toContain('data-status="failed"');
  });
});
