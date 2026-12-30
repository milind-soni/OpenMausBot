import { expect, it, vi } from "vitest";
import { createChatFeedbackRoute } from "./chat-feedback.ts";
import type { RouteContext } from "./pass.ts";

const ids = { botId: "bot", threadId: "thread", answerId: "answer", sendId: "send" };
const decide = vi.fn(async () => ({ kind: "feedback" as const, preference: "Lead with the owner." }));

function request(body: unknown = ids) {
  return {
    path: "/api/chat-feedback", method: "POST", auth: { kind: "loopback" }, req: {}, res: {},
    readBody: async () => body, json: vi.fn(),
  } as unknown as RouteContext;
}

it("rejects client-supplied conversation text without classifying", async () => {
  const current = vi.fn();
  const ctx = request({ ...ids, text: "untrusted" });
  await createChatFeedbackRoute(current)(ctx);
  expect(current).not.toHaveBeenCalled();
  expect(ctx.json).toHaveBeenCalledWith(ctx.res, 400, expect.anything());
});

it("sends a draft only to a still-authorized composer on the same exchange", async () => {
  for (const allowed of [true, false]) {
    const ctx = request();
    const check = { decide, answerId: ids.answerId };
    const current = vi.fn().mockReturnValueOnce(check).mockReturnValueOnce(allowed ? check : undefined);
    await createChatFeedbackRoute(current)(ctx);
    expect(current).toHaveBeenCalledTimes(2);
    expect(current).toHaveBeenCalledWith(ctx.auth, ids);
    expect(ctx.json).toHaveBeenCalledWith(ctx.res, 200, { draft: allowed ? "Lead with the owner." : null });
  }
});

it("returns no prompt for inaccessible, ordinary, temporary or uncertain turns", async () => {
  for (const kind of [undefined, "ordinary", "temporary", "uncertain", "save"] as const) {
    const ctx = request();
    await createChatFeedbackRoute(() => kind && ({
      answerId: ids.answerId,
      decide: async () => ({ kind, preference: "discard" }),
    }))(ctx);
    expect(ctx.json).toHaveBeenCalledWith(ctx.res, 200, { draft: null });
  }
});
