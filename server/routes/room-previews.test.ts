import { createServer } from "node:http";
import { json, readBody } from "../harness/http.ts";
import { describe, expect, it, vi } from "vitest";
import { RoomPreviews } from "../browser/room-previews.ts";
import { roomPreviewRoutes } from "./room-previews.ts";
import { PASS, type RouteContext } from "./pass.ts";

function fixture() {
  const previews = new RoomPreviews();
  const owner = { threadId: "topic", generation: "one" };
  const target = { session: "internal", audience: "room:launch" as const };
  const frame = { png: "image", format: "jpeg" as const };
  const capture = vi.fn(async () => frame);
  previews.register(owner, { ...target, botId: "bot", capture });
  let visible = true;
  const route = roomPreviewRoutes({
    previews,
    speakers: () => new Map([["topic", { botId: "bot" }], ["other", { botId: "hidden" }]]),
    match: (_, selection) => visible && selection.groupId === "launch" && selection.threadId === "topic" &&
      selection.botId === "bot" ? { owner, ...target } : undefined,
  });
  async function request(path: string, method = "GET") {
    const json = vi.fn();
    const res = { setHeader: vi.fn() };
    const result = await route({ method, path, res, json } as unknown as RouteContext);
    if (result === PASS) return PASS;
    expect(res.setHeader).toHaveBeenCalledWith("cache-control", "no-store");
    return json.mock.calls[0]?.slice(1);
  }
  return { route, request, capture, frame, revoke: () => { visible = false; } };
}

describe("room browser previews", () => {
  const list = "/api/groups/launch/browser-previews";
  const picture = list + "/topic/bot";

  it("only lists visible speakers and never hands out an interactive session", async () => {
    const { request, capture, frame } = fixture();
    expect(await request(list)).toEqual([200, { browsers: [{ threadId: "topic", botId: "bot" }] }]);
    expect(await request(picture.replace("launch", "elsewhere"))).toEqual([404, {}]);
    expect(await request(list + "/other/hidden")).toEqual([404, {}]);
    expect(await request(picture, "POST")).toBe(PASS);
    expect(capture).not.toHaveBeenCalled();
    expect(await request(picture)).toEqual([200, frame]);
  });

  it("rejects a late picture after the viewer loses access", async () => {
    const { request, capture, frame, revoke } = fixture();
    capture.mockImplementationOnce(async () => { revoke(); return frame; });
    expect(await request(picture)).toEqual([404, {}]);
    expect(await request(list)).toEqual([200, { browsers: [] }]);
  });
});

it("serves a read-only picture over HTTP and stops when the viewer loses access", async () => {
  const { route, frame, revoke } = fixture();
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    void route({ req, res, url, method: "GET", path: url.pathname, json, readBody, auth: { kind: "loopback", scopes: ["client"] } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const path = `http://127.0.0.1:${address.port}/api/groups/launch/browser-previews/topic/bot`;
    const result = await fetch(path);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual(frame);
    revoke();
    expect((await fetch(path)).status).toBe(404);
  } finally {
    server.close();
  }
});
