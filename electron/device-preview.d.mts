import type { Socket } from "node:net";

export type DevicePreviewOpened = { socket: Socket } | { refused: "port" } | { failed: "unreachable" | "refused" | "timeout" };
export interface DevicePreview { open(target: { preview: number }): Promise<DevicePreviewOpened> }
export declare function createDevicePreview(options?: {
  ownPorts?: () => Promise<readonly number[]> | readonly number[];
  connect?: (options: { host: string; port: number }) => Socket;
  connectMs?: number;
}): DevicePreview;
