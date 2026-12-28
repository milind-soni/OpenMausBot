import { useCallback, useEffect, useRef, useState } from "react";
import { addCapture, type PointCapture, type PointRecording } from "@/lib/point-chat";
import { clipSaid } from "../../../shared/screen-pick";
import { clipDemonstration } from "../../../shared/demonstration";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";

export const PICTURE_WAIT_MS = 10_000;

export function usePointCaptures(bridge: PointCardBridge) {
  const current = useRef<PointCapture[]>([]);
  const [captures, publish] = useState<PointCapture[]>([]);
  const [limited, setLimited] = useState(false);
  const pending = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const words = useRef(new Map<number, Extract<PointCardMessage, { kind: "words" }>["value"]>());
  const retired = useRef(new Set<number>());
  const received = useRef(0);
  const recordingNow = useRef<PointRecording | null>(null);
  const [recording, publishRecording] = useState<PointRecording | null>(null);
  const setRecording = useCallback((next: PointRecording | null) => {
    const old = recordingNow.current;
    if (old && old !== next) {
      if (old.video && old.video !== next?.video) URL.revokeObjectURL(old.video);
      for (const frame of old.frames) if (!next?.frames.some((each) => each.url === frame.url)) URL.revokeObjectURL(frame.url);
    }
    recordingNow.current = next;
    publishRecording(next);
    bridge.retain?.([...current.current.map(capture => capture.id), ...(next ? [next.id] : [])], received.current);
  }, [bridge]);
  const set = useCallback((next: PointCapture[]) => {
    for (const old of current.current) {
      if (old.picture && !next.some(capture => capture.picture?.url === old.picture!.url)) URL.revokeObjectURL(old.picture.url);
      if (!next.some(capture => capture.id === old.id)) {
        retired.current.add(old.id);
        clearTimeout(pending.current.get(old.id));
        pending.current.delete(old.id);
      }
    }
    for (const id of [...retired.current].slice(0, -64)) retired.current.delete(id);
    current.current = next;
    publish(next);
    bridge.retain?.([...next.map(capture => capture.id), ...(recordingNow.current ? [recordingNow.current.id] : [])], received.current);
  }, [bridge]);
  const remove = useCallback((id: number) => { set(current.current.filter(capture => capture.id !== id)); setLimited(false); }, [set]);
  const clear = useCallback(() => { set([]); setRecording(null); words.current.clear(); setLimited(false); }, [set, setRecording]);
  /** One step out of the recording, and its frame with it. */
  const removeStep = useCallback((index: number) => {
    const now = recordingNow.current;
    if (!now?.pick.steps[index]) return;
    const picture = now.pick.steps[index]!.picture;
    setRecording({ ...now, pick: { ...now.pick, steps: now.pick.steps.filter((_, at) => at !== index) }, frames: now.frames.filter((frame) => frame.name !== picture) });
  }, [setRecording]);
  useEffect(() => () => {
    for (const timer of pending.current.values()) clearTimeout(timer);
    for (const capture of current.current) if (capture.picture) URL.revokeObjectURL(capture.picture.url);
    const left = recordingNow.current;
    if (left?.video) URL.revokeObjectURL(left.video);
    for (const frame of left?.frames ?? []) URL.revokeObjectURL(frame.url);
  }, []);
  const heard = useCallback((message: PointCardMessage): string | null => {
    if (message.kind === "recording") {
      const value = message.value;
      received.current = Math.max(received.current, value.id);
      if (recordingNow.current?.id === value.id) return null;
      const named = new Set(value.pick.steps.flatMap((step) => (step.picture ? [step.picture] : [])));
      setRecording({
        id: value.id, pick: clipDemonstration(value.pick), app: value.app,
        frames: value.frames.filter((frame) => named.has(frame.name)).map((frame) => {
          const bytes = new Uint8Array(frame.bytes);
          return { name: frame.name, bytes, url: URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })) };
        }),
        video: value.video ? URL.createObjectURL(new Blob([new Uint8Array(value.video)], { type: "video/mp4" })) : null,
      });
      return null;
    }
    if (message.kind === "capture") {
      const value = message.value;
      received.current = Math.max(received.current, value.id);
      const spoken = words.current.get(value.id);
      words.current.delete(value.id);
      const capture: PointCapture = { ...value, ...(spoken ? { pick: { ...value.pick, said: clipSaid(spoken.said) } } : {}) };
      const next = addCapture(current.current, capture);
      if (!next.some(each => each.id === value.id)) { setLimited(true); bridge.retain?.(current.current.map(each => each.id), received.current); return null; }
      set(next);
      clearTimeout(pending.current.get(value.id));
      pending.current.set(value.id, setTimeout(() => {
        pending.current.delete(value.id);
        set(current.current.map(each => each.id === value.id && !each.picture ? { ...each, missing: "failed" } : each));
      }, PICTURE_WAIT_MS));
      return spoken?.said.text ?? null;
    }
    if (message.kind === "picture") {
      const value = message.value;
      if (!current.current.some(each => each.id === value.id)) return null;
      clearTimeout(pending.current.get(value.id)); pending.current.delete(value.id);
      if ("bytes" in value) {
        const bytes = new Uint8Array(value.bytes);
        const picture = { bytes, url: URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })), width: value.width, height: value.height };
        set(current.current.map(each => each.id === value.id ? { ...each, picture, missing: undefined } : each));
      } else set(current.current.map(each => each.id === value.id ? { ...each, missing: value.error } : each));
    }
    if (message.kind === "words") {
      const value = message.value;
      if (retired.current.has(value.id)) return null;
      if (!current.current.some(each => each.id === value.id)) {
        words.current.set(value.id, value);
        for (const id of [...words.current.keys()].slice(0, -16)) words.current.delete(id);
        return null;
      }
      const said = clipSaid(value.said);
      set(current.current.map(each => each.id === value.id ? { ...each, pick: { ...each.pick, said } } : each));
      return said.text;
    }
    return null;
  }, [bridge, set]);
  return { captures, current, recording, setRecording, removeStep, limited, heard, remove, clear, set, pending: captures.some(each => !each.picture && !each.missing) };
}
