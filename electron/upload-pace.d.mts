import type { IncomingMessage, Server } from "node:http";

export interface UploadPace {
  windowMs: number;
  bytes: number;
}

export const UPLOAD_PACE: Readonly<UploadPace>;
export function allowLongUpload(req: IncomingMessage): void;
export function paceUploads(server: Server, pace?: Readonly<UploadPace>, answer?: string): void;
