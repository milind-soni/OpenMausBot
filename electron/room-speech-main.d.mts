export interface RoomSpeechHost {
  /** Electron's own objects, or a test's stand-ins for them. */
  ipcMain: { on(channel: string, listener: (event: any) => void): unknown; handle(channel: string, listener: (event: any, ...args: any[]) => unknown): unknown };
  speech: { busy(): boolean; start(sink: any, options: { endpointMs: number }): unknown; stop(sink: any): unknown };
  enrolledMac?: (origin: string, call: any, fetch: any) => Promise<unknown>;
  pairing?: (event: any) => any;
  selectedOrigin(event: any): string | null | undefined;
  placeTurn(): number | null;
  parent(): any;
  dialog: { showMessageBox(...args: any[]): Promise<{ response: number }> };
  Tray: new (image: any) => any;
  Menu: { buildFromTemplate(items: any[]): unknown };
  nativeImage: { createEmpty(): unknown };
  t(key: string, values?: Record<string, unknown>): string;
}
export function installRoomSpeech(host: RoomSpeechHost): { stop(): void };
