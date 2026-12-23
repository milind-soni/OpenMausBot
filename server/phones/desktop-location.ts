import { randomUUID } from "node:crypto";
import { desktopParent, type DesktopParent } from "../parent-port.ts";

export const desktopLocationTool = {
  name: "DESKTOP_GET_LOCATION",
  description: "Ask once for this desktop's current coordinates and accuracy in metres when the owner needs local information. Never use as a phone location or retry a refusal.",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
} as const;

export type ReadLocation = (botName: string) => Promise<Record<string, number> | null>;

export function locationBridge(parent: DesktopParent): ReadLocation {
  let pending: { id: string; finish: (point: Record<string, number> | null) => void } | undefined;
  parent.on("message", ({ data }) => {
    if (!pending || !data || typeof data !== "object" || !("type" in data) || data.type !== "desktop-location-result"
      || !("id" in data) || data.id !== pending.id) return;
    const point = "point" in data ? data.point : null;
    if (point && typeof point === "object" && "latitude" in point && "longitude" in point && "accuracy" in point) {
      const { latitude, longitude, accuracy } = point;
      if (typeof latitude === "number" && Math.abs(latitude) <= 90 && typeof longitude === "number" && Math.abs(longitude) <= 180
        && typeof accuracy === "number" && Number.isFinite(accuracy) && accuracy >= 0) {
        return pending.finish({ latitude, longitude, accuracy });
      }
    }
    pending.finish(null);
  });
  return async botName => {
    if (pending) return null;
    return new Promise(resolve => {
      const id = randomUUID();
      const deadline = AbortSignal.timeout(60_000);
      const expire = () => finish(null);
      function finish(point: Record<string, number> | null) {
        deadline.removeEventListener("abort", expire);
        pending = undefined;
        resolve(point);
      }
      pending = { id, finish };
      deadline.addEventListener("abort", expire);
      try {
        parent.postMessage({ type: "desktop-location", id, botName });
      } catch {
        finish(null);
      }
    });
  };
}

export const desktopLocation = desktopParent && locationBridge(desktopParent);
