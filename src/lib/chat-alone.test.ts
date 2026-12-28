import { describe, expect, it, vi } from "vitest";

import { loadLocale, setLocale, t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { saveOrChatAlone } from "./chat-alone";

const pick = { modelSelection: { instanceId: "codex", model: "gpt-5.6" }, updateBotDefault: true, resetApprovalToAsk: true };
const roomRound = () => new ApiError("the bot is working — stop it before changing models", 409);
/** A save the server refuses while it asks for the bot's model, and takes for the chat alone. */
const server = (refusal: unknown) => vi.fn((sent: { updateBotDefault?: boolean }) => sent.updateBotDefault ? Promise.reject(refusal) : Promise.resolve("saved"));

describe("a Switch AI pick that also asks for the bot's model", () => {
  it("is saved as asked when the server takes it, without its fallback", async () => {
    const save = vi.fn(() => Promise.resolve("saved")), kept = vi.fn();
    await expect(saveOrChatAlone({ ...pick, orChatAlone: { ask: false, name: "Maus" } }, save, kept)).resolves.toBe("saved");
    expect(save.mock.calls).toEqual([[pick]]);
    expect(kept).not.toHaveBeenCalled();
  });

  it.each([
    ["the chat's own switch needs Ask", true, { resetApprovalToAsk: true }],
    ["only the bot's switch needed Ask", false, {}],
  ])("switches the chat alone when the bot's model is refused, keeping Ask only when %s", async (_when, ask, reset) => {
    const save = server(roomRound()), kept = vi.fn();
    await expect(saveOrChatAlone({ ...pick, orChatAlone: { ask, name: "Maus" } }, save, kept)).resolves.toBe("saved");
    expect(save.mock.calls[1]).toEqual([{ modelSelection: pick.modelSelection, updateBotDefault: false, ...reset }]);
    expect(kept).toHaveBeenCalledWith({ type: "notice", notice: expect.objectContaining({ kind: "note", text: expect.stringContaining("Maus") }) });
  });

  it.each([
    ["a 403", new ApiError("forbidden", 403)],
    ["the room-round refusal through the desktop's Ask bridge", new Error("Error invoking remote method 'approvals:set-trusted-mode': Error: Stop work in the selected scope before switching its permissions")],
  ])("takes %s for a refusal", async (_what, refusal) => {
    const save = server(refusal), kept = vi.fn();
    await saveOrChatAlone({ ...pick, orChatAlone: { ask: true, name: "Maus" } }, save, kept);
    expect(save).toHaveBeenCalledTimes(2);
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("takes the bridge's English busy-bot line for a refusal in another app language", async () => {
    await loadLocale("zh");
    try {
      expect(t("serverError.model.botBusy")).not.toContain("the bot is working");
      const save = server(new Error("Error invoking remote method 'approvals:set-trusted-mode': Error: the bot is working — stop it before changing models")), kept = vi.fn();
      await expect(saveOrChatAlone({ ...pick, orChatAlone: { ask: true, name: "Maus" } }, save, kept)).resolves.toBe("saved");
      expect(save).toHaveBeenCalledTimes(2);
      expect(kept).toHaveBeenCalledTimes(1);
    } finally {
      setLocale("en");
    }
  });

  it.each([
    ["a lost request", new TypeError("Failed to fetch")],
    ["a refusal of the model itself", new ApiError("model \"x\" is not offered", 400)],
  ])("passes on %s without a chat-alone save", async (_what, failure) => {
    const save = server(failure), kept = vi.fn();
    await expect(saveOrChatAlone({ ...pick, orChatAlone: { ask: true, name: "Maus" } }, save, kept)).rejects.toBe(failure);
    expect(save).toHaveBeenCalledTimes(1);
    expect(kept).not.toHaveBeenCalled();
  });

  it("passes on a refusal for a pick with no fallback (Bot settings outside Switch AI)", async () => {
    const save = server(roomRound()), kept = vi.fn();
    await expect(saveOrChatAlone(pick, save, kept)).rejects.toBeInstanceOf(ApiError);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
