import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MICROPHONE_KEY, chooseMicrophone, chosenMicrophone, chosenMicrophoneMissing, listMicrophones, microphoneAudio, openMicrophone } from "./microphone";

const saved = new Map<string, string>();
const fakeStorage = {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => void saved.set(key, value),
  removeItem: (key: string) => void saved.delete(key),
};

beforeEach(() => {
  saved.clear();
  vi.stubGlobal("localStorage", fakeStorage);
  chooseMicrophone("");
});
afterEach(() => {
  chooseMicrophone("");
  vi.unstubAllGlobals();
});

describe("microphone choice", () => {
  it("starts at the computer's default microphone and asks for no device", () => {
    expect(chosenMicrophone()).toBe("");
    expect(microphoneAudio()).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
  });

  it("asks for exactly the chosen microphone and keeps the choice on this computer", () => {
    chooseMicrophone("usb-mic");
    expect(saved.get(MICROPHONE_KEY)).toBe("usb-mic");
    expect(microphoneAudio()).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: { exact: "usb-mic" } });
    chooseMicrophone("");
    expect(saved.has(MICROPHONE_KEY)).toBe(false);
    expect(microphoneAudio()).not.toHaveProperty("deviceId");
  });

  it("names a missing chosen microphone only when the request asked for one", async () => {
    const failWith = (error: unknown) => openMicrophone(async () => { throw error; }).catch((caught: unknown) => caught);
    expect(chosenMicrophoneMissing(await failWith({ name: "OverconstrainedError" }))).toBe(false);
    expect(chosenMicrophoneMissing(await failWith(new DOMException("gone", "NotFoundError")))).toBe(false);
    chooseMicrophone("usb-mic");
    expect(chosenMicrophoneMissing(await failWith({ name: "OverconstrainedError" }))).toBe(true);
    expect(chosenMicrophoneMissing(await failWith(new DOMException("gone", "NotFoundError")))).toBe(true);
    expect(chosenMicrophoneMissing(await failWith(new DOMException("no", "NotAllowedError")))).toBe(false);
    expect(chosenMicrophoneMissing({ name: "OverconstrainedError" })).toBe(false);
  });

  it("judges a failure by the microphone its request asked for, not a choice made meanwhile", async () => {
    chooseMicrophone("usb-mic");
    const asked: MediaTrackConstraints[] = [];
    const cleared = await openMicrophone(async (audio) => {
      asked.push(audio);
      chooseMicrophone("");
      throw new DOMException("gone", "OverconstrainedError");
    }).catch((caught: unknown) => caught);
    expect(asked[0]).toHaveProperty("deviceId", { exact: "usb-mic" });
    expect(chosenMicrophoneMissing(cleared)).toBe(true);
    const chosenLater = await openMicrophone(async () => {
      chooseMicrophone("usb-mic");
      throw new DOMException("none", "NotFoundError");
    }).catch((caught: unknown) => caught);
    expect(chosenMicrophoneMissing(chosenLater)).toBe(false);
  });

  it("fails the listing when the browser gives no device information", async () => {
    vi.stubGlobal("navigator", {});
    await expect(listMicrophones()).rejects.toThrow();
    vi.stubGlobal("navigator", { mediaDevices: {} });
    await expect(listMicrophones()).rejects.toThrow();
  });

  it("lists real microphones without the browser's default aliases or other devices", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices: async () => [
      { kind: "audioinput", deviceId: "default", label: "Default - Built-in" },
      { kind: "audioinput", deviceId: "communications", label: "Communications" },
      { kind: "audioinput", deviceId: "built-in", label: "Built-in Microphone" },
      { kind: "audioinput", deviceId: "usb-mic", label: "" },
      { kind: "audiooutput", deviceId: "speakers", label: "Speakers" },
      { kind: "videoinput", deviceId: "cam", label: "Camera" },
    ] } });
    await expect(listMicrophones()).resolves.toEqual({ microphones: [{ id: "built-in", label: "Built-in Microphone" }, { id: "usb-mic", label: "" }], namesHidden: true });
  });

  it("says the names are hidden when the browser hides the microphone ids too", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices: async () => [{ kind: "audioinput", deviceId: "", label: "" }] } });
    await expect(listMicrophones()).resolves.toEqual({ microphones: [], namesHidden: true });
  });

  it("follows a choice another window stored after this one chose", () => {
    chooseMicrophone("usb-mic");
    saved.set(MICROPHONE_KEY, "built-in");
    expect(chosenMicrophone()).toBe("built-in");
  });

  it("keeps the choice for this session when the computer can't store it", () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
    chooseMicrophone("usb-mic");
    expect(chosenMicrophone()).toBe("usb-mic");
  });
});
