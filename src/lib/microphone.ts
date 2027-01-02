// The microphone the person chose on this computer. Device ids belong to this browser profile, so the choice is kept
// here, not on the server. Empty means the computer's own default microphone.
import { useSyncExternalStore } from "react";

export const MICROPHONE_KEY = "omb-microphone";

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true } as const;

let sessionChoice: string | undefined;
// Failures of requests that asked for a chosen microphone exactly and found it missing.
const missingRequests = new WeakSet<object>();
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
  globalThis.window?.ogb?.speechInput?.(id);
  notify();
}

export function useChosenMicrophone(): string {
  return useSyncExternalStore(subscribe, chosenMicrophone, chosenMicrophone);
}

/** What every page recording asks for: the chosen microphone exactly, so a missing one fails instead of another
 * microphone being heard in its place. */
export function microphoneAudio(id = chosenMicrophone()): MediaTrackConstraints {
  return id ? { ...AUDIO, deviceId: { exact: id } } : { ...AUDIO };
}

/** Opens a recording with microphoneAudio(). A failure is judged by the microphone this request asked for, so a choice
 * changed in another window while it was pending doesn't change what the failure means. */
export async function openMicrophone(open: (audio: MediaTrackConstraints) => Promise<MediaStream>): Promise<MediaStream> {
  const id = chosenMicrophone();
  try {
    return await open(microphoneAudio(id));
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (id && typeof error === "object" && error !== null && (name === "OverconstrainedError" || name === "NotFoundError")) {
      missingRequests.add(error);
    }
    throw error;
  }
}

/** The chosen microphone could not be opened: it is unplugged, or this computer no longer knows it. */
export function chosenMicrophoneMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && missingRequests.has(error);
}

export type MicrophoneOption = { id: string; label: string };
export type MicrophoneList = { microphones: MicrophoneOption[]; namesHidden: boolean };

/** The microphones this computer has, without the browser's own "default" and "communications" aliases. Names stay
 * empty until the page may use the microphone; some browsers then hide the ids too, so namesHidden looks at every
 * microphone the browser reported. */
export async function listMicrophones(): Promise<MicrophoneList> {
  const media = globalThis.navigator?.mediaDevices;
  // No device information at all is not the same as no microphones.
  if (typeof media?.enumerateDevices !== "function") throw new Error("This browser can't list microphones.");
  const inputs = (await media.enumerateDevices()).filter((device) => device.kind === "audioinput");
  return {
    microphones: inputs
      .filter((device) => device.deviceId && device.deviceId !== "default" && device.deviceId !== "communications")
      .map((device) => ({ id: device.deviceId, label: device.label })),
    namesHidden: inputs.some((device) => !device.label),
  };
}
