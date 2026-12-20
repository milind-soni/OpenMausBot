import { describe, expect, it } from "vitest";
import { RoomPreviews, sameBrowser } from "./room-previews.ts";

function fixture() {
  const previews = new RoomPreviews();
  const turn = { threadId: "topic", generation: "one" };
  const frame = { png: "image", format: "jpeg" as const, viewerId: "private" };
  let allowed = true;
  const source = { botId: "bot", audience: "room:launch" as const, session: "isolated", capture: async () => frame };
  const current = () => allowed ? turn : undefined;
  return { previews, turn, source, current, revoke: () => { allowed = false; } };
}

describe("room previews", () => {
  it("accepts a rebuilt launch spec but rejects a switch or close", () => {
    const spec = { command: "chrome", args: ["profile"], env: { LANG: "en" } };
    expect(sameBrowser(spec, structuredClone(spec))).toBe(true);
    expect(sameBrowser(spec, { ...spec, args: ["other"] })).toBe(false);
    expect(sameBrowser(spec, { ...spec, env: {} })).toBe(false);
    expect(sameBrowser(spec, undefined)).toBe(false);
  });

  it("only returns pixels from the current bot's registered room session", async () => {
    const { previews, turn, source, current } = fixture();
    expect(previews.available(current, source)).toBe(false);
    previews.register(turn, source);
    expect(await previews.frame(current, source)).toEqual({ png: "image", format: "jpeg" });
    for (const change of [{ botId: "other" }, { session: "new" }, { audience: "room:other" as const }]) {
      expect(await previews.frame(current, { ...source, ...change })).toBeNull();
    }
    expect(await previews.frame(() => ({ ...turn, generation: "two" }), source)).toBeNull();
  });

  it.each(["revoke", "replace", "held"])("drops a pending capture on %s", async (event) => {
    const { previews, turn, source, current, revoke } = fixture();
    previews.register(turn, { ...source, capture: async () => {
      if (event === "revoke") revoke();
      if (event === "replace") previews.register(turn, source);
      if (event === "held") throw new Error("a person holds the browser");
      return source.capture();
    } });
    expect(await previews.frame(current, source)).toBeNull();
  });

  it("skips or drops a capture when the tool call's browser changed", async () => {
    const { previews, turn, source, current } = fixture();
    let browser = "old", captures = 0;
    previews.register(turn, { ...source, unchanged: () => browser === "old", capture: async () => { captures++; browser = "new"; return source.capture(); } });
    expect(await previews.frame(current, source)).toBeNull();
    expect(await previews.frame(current, source)).toBeNull();
    expect(captures).toBe(1);
  });

  it("shares one capture between viewers asking at the same time", async () => {
    const { previews, turn, source, current } = fixture();
    let captures = 0;
    previews.register(turn, { ...source, capture: async () => { captures++; return source.capture(); } });
    const frames = await Promise.all([previews.frame(current, source), previews.frame(current, source)]);
    expect(frames).toEqual([{ png: "image", format: "jpeg" }, { png: "image", format: "jpeg" }]);
    expect(captures).toBe(1);
    await previews.frame(current, source);
    expect(captures).toBe(2);
  });
});
