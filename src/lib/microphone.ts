// The microphone the person chose on this computer. Device ids belong to this browser profile, so the choice is kept
// here, not on the server. Empty means the computer's own default microphone.
import { useSyncExternalStore } from "react";

export const MICROPHONE_KEY = "omb-microphone";

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true } as const;

let sessionChoice: string | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function chosenMicrophone(): string {
  if (sessionChoice !== undefined) return sessionChoice;
  try {
    return storage()?.getItem(MICROPHONE_KEY) ?? "";
  } catch {
    return "";
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== MICROPHONE_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

/** "" goes back to the computer's default microphone. */
export function chooseMicrophone(id: string): void {
  // Held here only while this computer can't store it, so a later choice made in another window still counts here.
  sessionChoice = id;
  try {
    const saved = storage();
    if (saved) {
      if (id) saved.setItem(MICROPHONE_KEY, id);
      else saved.removeItem(MICROPHONE_KEY);
      sessionChoice = undefined;
    }
  } catch {
  }
  notify();
}

export function useChosenMicrophone(): string {
  return useSyncExternalStore(subscribe, chosenMicrophone, chosenMicrophone);
}

/** What every page recording asks for: the chosen microphone exactly, so a missing one fails instead of another
 * microphone being heard in its place. */
export function microphoneAudio(): MediaTrackConstraints {
  const id = chosenMicrophone();
  return id ? { ...AUDIO, deviceId: { exact: id } } : { ...AUDIO };
}

/** The chosen microphone could not be opened: it is unplugged, or this computer no longer knows it. */
export function chosenMicrophoneMissing(error: unknown): boolean {
  if (!chosenMicrophone()) return false;
  const name = (error as { name?: unknown } | null)?.name;
  return name === "OverconstrainedError" || name === "NotFoundError";
}

export type MicrophoneOption = { id: string; label: string };
export type MicrophoneList = { microphones: MicrophoneOption[]; namesHidden: boolean };

/** The microphones this computer has, without the browser's own "default" and "communications" aliases. Names stay
 * empty until the page may use the microphone; some browsers then hide the ids too, so namesHidden looks at every
 * microphone the browser reported. */
export async function listMicrophones(): Promise<MicrophoneList> {
  const devices = await globalThis.navigator?.mediaDevices?.enumerateDevices?.();
  const inputs = (devices ?? []).filter((device) => device.kind === "audioinput");
  return {
    microphones: inputs
      .filter((device) => device.deviceId && device.deviceId !== "default" && device.deviceId !== "communications")
      .map((device) => ({ id: device.deviceId, label: device.label })),
    namesHidden: inputs.some((device) => !device.label),
  };
}
