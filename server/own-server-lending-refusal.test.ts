import { afterEach, describe, expect, it, vi } from "vitest";

import { ownServerLendingRefusal } from "./own-server-lending-refusal.ts";

afterEach(() => vi.useRealTimers());
const at = Date.UTC(2026, 11, 17, 22, 0);
const lent = (extra: Record<string, unknown> = {}) => ({ name: "OFFICE-PC", platform: "win32" as const, online: true, lastSeenAt: at, ...extra });

describe("the refusal a server of one person's own gives for the person's lent computer", () => {
  it("gives an unverified room request the same guidance regardless of device status", () => {
    const room = ownServerLendingRefusal([lent()], true);
    expect(room?.say).toContain("one-to-one chat");
    expect(room?.unavailable).toContain("could not be verified");
    expect(ownServerLendingRefusal([lent({ online: false })], true)).toEqual(room);
    expect(ownServerLendingRefusal([], true)).toBeNull();
  });

  it("tells an unattributed conversation the lending rule, word for word, while the computer is online", () => {
    expect(ownServerLendingRefusal([lent()])).toEqual({
      unavailable: "This conversation can't use their PC (OFFICE-PC): it is lent, and not offline, but only a conversation the person started themselves, with their own message, can use it. Tell them so in one sentence with the say field, and don't use another place instead unless they ask.",
      say: "Only a conversation you start yourself can use your PC. Ask for it in a new conversation with this bot.",
    });
  });

  it("says the computer is offline and to open OpenMausBot on it when it is lent but offline", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at + 17 * 60_000);
    const refused = ownServerLendingRefusal([lent({ online: false })]);
    expect(refused?.unavailable).toBe("This conversation can't use their PC (OFFICE-PC): it is lent but has been offline for 17 min — OpenMausBot on it is closed, or the PC is asleep or off. Only a conversation the person started themselves, with their own message, can use it once it is back. Tell them so in one sentence with the say field, and don't use another place instead unless they ask.");
    expect(refused?.unavailable).not.toContain("not offline");
    expect(refused?.say).toBe("Your PC is lent but has been offline for 17 min. Open OpenMausBot on that PC; it reconnects by itself.");
    expect(refused?.say).not.toContain("new conversation");
    for (const sentence of [refused?.unavailable, refused?.say]) expect(sentence).not.toMatch(/Cloud/u);
    expect(ownServerLendingRefusal([lent({ name: "STUDIO-MAC", platform: "darwin", online: false })])?.say).toContain("that Mac");
  });

  it("reports the status of the computer the sentence names, not another lent computer's", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at + 17 * 60_000);
    const online = ownServerLendingRefusal([lent(), lent({ name: "CABIN-PC", online: false })]);
    expect(online?.unavailable).toContain("their PC (OFFICE-PC): it is lent, and not offline");
    const offline = ownServerLendingRefusal([lent({ online: false }), lent({ name: "CABIN-PC" })]);
    expect(offline?.unavailable).toContain("their PC (OFFICE-PC): it is lent but has been offline");
  });

  it("answers nothing when the person lends this server no computer", () => {
    expect(ownServerLendingRefusal([])).toBeNull();
  });
});
