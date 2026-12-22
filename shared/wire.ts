import type { ServerFrame } from "../packages/phone-protocol/src/wire.ts";

export * from "../packages/phone-protocol/src/effort-levels.ts";
export * from "../packages/phone-protocol/src/thread-list.ts";
export * from "../packages/phone-protocol/src/wire.ts";
export * from "../packages/phone-protocol/src/meeting-blockers.ts";
export { VOICE_PLAYBACK_RATES } from "./voice-playback.ts";
export type { VoicePlaybackRate } from "./voice-playback.ts";

/** The direct browser event socket's text message. Only sequenced frames have a replay id. */
export interface EventFeedMessage {
  id?: string;
  frame: ServerFrame | { kind: "ping" };
}
