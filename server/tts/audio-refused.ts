/** A speech service answered that it cannot take this file, as opposed to this key, this account or this moment. */
export class AudioRefused extends Error {}

export const TRANSCRIBE_TIMEOUT_MS = 60_000;

const REFUSED_FILE = [400, 415, 422];

export const transcribeFailure = (status: number, message: string): Error =>
  REFUSED_FILE.includes(status) ? new AudioRefused(message) : new Error(message);

export type RecordingMime = "audio/wav" | "audio/ogg";

export const recordingName = (mime: RecordingMime) => (mime === "audio/ogg" ? "speech.ogg" : "speech.wav");
