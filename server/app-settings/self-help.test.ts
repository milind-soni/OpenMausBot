import { describe, expect, it } from "vitest";

import { createAppSettings, type AppSettingsDeps } from "./host.ts";

const turn = { botId: "kiwi", threadId: "t-kiwi", generation: "g1" };

function settings(selfHelp?: AppSettingsDeps["selfHelp"]) {
  return createAppSettings({
    store: { appendMessage: () => { throw new Error("nothing is posted"); }, bot: () => undefined, messagesFor: () => [], patchMessage: () => null } as never,
    dataDir: "/nowhere",
    entries: [],
    turnOwner: () => "owner",
    guestDriven: () => false,
    requestCredential: async () => { throw new Error("no card"); },
    connectorThread: () => null,
    language: () => undefined,
    ...(selfHelp ? { selfHelp } : {}),
  });
}

describe("app_settings about and doctor", () => {
  it("are refused where the server has no self-help", async () => {
    for (const action of ["about", "doctor"]) {
      const answer = await settings().handle({ action }, turn);
      expect(answer.status).toBe(404);
      expect(String(answer.body.error)).toContain("not available on this server");
    }
  });

  it("answer with the host's text when on, the doctor for this turn", async () => {
    const asked: unknown[] = [];
    const handle = settings({ about: () => "This is OpenMausBot 0.1.195.", doctor: async (from) => { asked.push(from); return "Setup check"; } });
    expect((await handle.handle({ action: "about" }, turn)).body.text).toBe("This is OpenMausBot 0.1.195.");
    expect((await handle.handle({ action: "doctor" }, turn)).body.text).toBe("Setup check");
    expect(asked).toEqual([turn]);
  });
});
